import { createHash } from "node:crypto";
import {
  type FileHandle,
  mkdtemp,
  open,
  readdir,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DigestMismatchError,
  InvalidDigestError,
  SizeLimitExceededError,
  type StagedUpload,
  StagedUploadClosedError,
  UnknownStagedUploadError,
} from "./index";
import { LocalAttachmentStore, STAGE_LEASE_MS } from "./local";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
async function* chunks(...parts: string[]) {
  for (const p of parts) yield Buffer.from(p);
}
async function textOf(input: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of input) parts.push(Buffer.from(c));
  return Buffer.concat(parts).toString();
}
const readText = async (s: LocalAttachmentStore, d: string) =>
  textOf(await s.read(d));
let root: string;
let store: LocalAttachmentStore;
const objectPath = (d: string) => join(root, "objects", d.slice(0, 2), d);
const stageNames = () => readdir(join(root, "staging"));
async function fileHandlePrototype(): Promise<FileHandle> {
  const probe = await open(join(root, "probe"), "w");
  await probe.close();
  return Object.getPrototypeOf(probe);
}
async function backdateStages(ageMs = STAGE_LEASE_MS + 60_000): Promise<void> {
  const when = new Date(Date.now() - ageMs);
  for (const n of await stageNames())
    await utimes(join(root, "staging", n), when, when);
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-storage-"));
  store = new LocalAttachmentStore({ rootDir: root });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
describe("LocalAttachmentStore", () => {
  it("puts, stats and reads streamed bytes, including empty", async () => {
    const ref = await store.put(chunks("hello ", "world"));
    expect(ref).toEqual({ digest: sha("hello world"), byteLength: 11 });
    expect(await store.stat(ref.digest)).toEqual(ref);
    expect(await readText(store, ref.digest)).toBe("hello world");
    const empty = await store.put(chunks());
    expect(empty).toEqual({ digest: sha(""), byteLength: 0 });
    expect(await readText(store, empty.digest)).toBe("");
    await expect(store.read(sha("missing"))).rejects.toThrow("not found");
  });
  it("deduplicates retries and concurrent uploads", async () => {
    const first = await store.put(chunks("same bytes"));
    const before = await stat(objectPath(first.digest));
    expect(await store.put(chunks("same ", "bytes"))).toEqual(first);
    const upload = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return store.put(chunks("concurrent"));
    };
    const refs = await Promise.all([upload(), upload(), upload()]);
    expect(new Set(refs.map((r) => r.digest)).size).toBe(1);
    const after = await stat(objectPath(first.digest));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await readText(store, refs[0]?.digest ?? "")).toBe("concurrent");
  });
  it("03.09 interrupted upload: crash and dropped stream", async () => {
    const accepted = await store.put(chunks("accepted"));
    const crashed = new LocalAttachmentStore({ rootDir: root });
    const handle = await crashed.begin();
    await handle.write(Buffer.from("partial"));
    await backdateStages();
    const reopened = new LocalAttachmentStore({ rootDir: root });
    expect(await reopened.cleanupStale()).toBeGreaterThanOrEqual(1);
    expect(await stageNames()).toEqual([]);
    expect(await readText(reopened, accepted.digest)).toBe("accepted");
    const recovered = await reopened.put(chunks("partial"));
    expect(await readText(reopened, recovered.digest)).toBe("partial");
    const failing = async function* () {
      yield Buffer.from("cut off");
      throw new Error("connection dropped");
    };
    await expect(reopened.put(failing())).rejects.toThrow("dropped");
    expect(await stageNames()).toEqual([]);
    expect(await readText(reopened, accepted.digest)).toBe("accepted");
    const controller = new AbortController();
    const stream = async function* () {
      yield Buffer.from("first ");
      controller.abort();
      yield Buffer.from("second");
    };
    await expect(
      store.put(stream(), { signal: controller.signal }),
    ).rejects.toThrow("aborted");
    expect(await stageNames()).toEqual([]);
    expect(await readText(reopened, accepted.digest)).toBe("accepted");
  });
  it("enforces maxBytes and cleans the stage", async () => {
    const limited = new LocalAttachmentStore({ rootDir: root, maxBytes: 5 });
    const accepted = await limited.put(chunks("abc"));
    await expect(limited.put(chunks("ab", "cdef"))).rejects.toThrow(
      SizeLimitExceededError,
    );
    const handle = await limited.begin();
    await handle.write(Buffer.from("12345"));
    await expect(handle.write(Buffer.from("6"))).rejects.toThrow(
      SizeLimitExceededError,
    );
    await expect(handle.write(Buffer.from("x"))).rejects.toThrow(
      StagedUploadClosedError,
    );
    expect(await stageNames()).toEqual([]);
    expect(await readText(limited, accepted.digest)).toBe("abc");
  });
  it("rejects bad digests; malformed expectation keeps stage retryable", async () => {
    const good = sha("data");
    const bad = ["", "../etc/passwd", good.toUpperCase(), good.slice(1)];
    bad.push("g".repeat(64), `${good}/x`);
    for (const d of bad) {
      await expect(store.stat(d)).rejects.toThrow(InvalidDigestError);
      await expect(store.read(d)).rejects.toThrow(InvalidDigestError);
    }
    const handle = await store.begin();
    await handle.write(Buffer.from("data"));
    await expect(store.finish(handle, "../escape")).rejects.toThrow(
      InvalidDigestError,
    );
    await expect(store.finish(handle, good)).resolves.toEqual({
      digest: good,
      byteLength: 4,
    });
  });
  it("does not publish bytes mismatching the expected digest", async () => {
    const handle = await store.begin();
    await handle.write(Buffer.from("actual bytes"));
    await expect(store.finish(handle, sha("other"))).rejects.toThrow(
      DigestMismatchError,
    );
    expect(await store.stat(sha("actual bytes"))).toBeNull();
    expect(await stageNames()).toEqual([]);
    const ref = await store.put(chunks("actual bytes"), {
      expectedDigest: sha("actual bytes"),
    });
    expect(ref.byteLength).toBe(12);
  });
  it("abort repeats safely; finish retries return the same ref", async () => {
    await store.put(chunks("keep me"));
    const abandoned = await store.begin();
    await abandoned.write(Buffer.from("discard"));
    await abandoned.abort();
    await abandoned.abort();
    await expect(abandoned.write(Buffer.from("x"))).rejects.toThrow(
      StagedUploadClosedError,
    );
    await expect(store.finish(abandoned)).rejects.toThrow(
      StagedUploadClosedError,
    );
    const done = await store.begin();
    await done.write(Buffer.from("keep me"));
    const ref = await store.finish(done);
    await expect(store.finish(done)).resolves.toEqual(ref);
    await done.abort();
    expect(await readText(store, ref.digest)).toBe("keep me");
  });
  it("cleanupStale removes only stale stages, not finals or active ones", async () => {
    const accepted = await store.put(chunks("final"));
    const active = await store.begin();
    await active.write(Buffer.from("writing"));
    await backdateStages();
    const future = new Date(Date.now() + 1000);
    expect(await store.cleanupStale({ before: future })).toBe(0);
    const activeRef = await store.finish(active);
    const crashed = new LocalAttachmentStore({ rootDir: root });
    await crashed.begin();
    await backdateStages();
    expect(await store.cleanupStale()).toBeGreaterThanOrEqual(1);
    expect(await stageNames()).toEqual([]);
    expect(await readText(store, accepted.digest)).toBe("final");
    expect(await readText(store, activeRef.digest)).toBe("writing");
  });
  it("rejects forged handles; reopens after restart", async () => {
    const accepted = await store.put(chunks("untouched"));
    const forged = {
      path: objectPath(accepted.digest),
    } as unknown as StagedUpload;
    await expect(store.finish(forged)).rejects.toThrow(
      UnknownStagedUploadError,
    );
    await expect(store.abort(forged)).rejects.toThrow(UnknownStagedUploadError);
    const other = new LocalAttachmentStore({
      rootDir: join(root, "elsewhere"),
    });
    const foreign = await other.begin();
    await expect(store.finish(foreign)).rejects.toThrow(
      UnknownStagedUploadError,
    );
    await foreign.abort();
    const reopened = new LocalAttachmentStore({ rootDir: root });
    expect(await reopened.stat(accepted.digest)).toEqual(accepted);
    expect(await readText(reopened, accepted.digest)).toBe("untouched");
  });
  it("holds the byte budget across overlapping writes", async () => {
    const handle = await store.begin({ maxBytes: 4 });
    const results = await Promise.allSettled([
      handle.write(Buffer.from("123")),
      handle.write(Buffer.from("456")),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(results[1]).toMatchObject({
      reason: expect.any(SizeLimitExceededError),
    });
    await expect(store.finish(handle)).rejects.toThrow(StagedUploadClosedError);
    expect(await store.stat(sha("123456"))).toBeNull();
    expect(await stageNames()).toEqual([]);
  });
  it("runs overlapping write, finish and abort in call order", async () => {
    const handle = await store.begin();
    const reused = Buffer.from("one ");
    const first = handle.write(reused);
    reused.write("two ");
    const second = handle.write(reused);
    reused.fill("x");
    const finished = store.finish(handle);
    const late = expect(handle.write(Buffer.from("late"))).rejects.toThrow(
      StagedUploadClosedError,
    );
    const aborted = handle.abort();
    await Promise.all([first, second, late, aborted]);
    const ref = await finished;
    expect(ref).toEqual({ digest: sha("one two "), byteLength: 8 });
    expect(await readText(store, ref.digest)).toBe("one two ");

    const dropped = await store.begin();
    const write = dropped.write(Buffer.from("dropped"));
    const abort = dropped.abort();
    await expect(store.finish(dropped)).rejects.toThrow(
      StagedUploadClosedError,
    );
    await Promise.all([write, abort]);
    expect(await store.stat(sha("dropped"))).toBeNull();
    expect(await stageNames()).toEqual([]);
  });
  it("rejects a finish retry that expects another digest", async () => {
    const handle = await store.begin();
    await handle.write(Buffer.from("data"));
    const [first, overlapping] = await Promise.allSettled([
      store.finish(handle, sha("data")),
      store.finish(handle, sha("other")),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(overlapping).toMatchObject({
      reason: expect.any(DigestMismatchError),
    });
    await expect(store.finish(handle, sha("other"))).rejects.toThrow(
      DigestMismatchError,
    );
    expect((await store.finish(handle, sha("data"))).digest).toBe(sha("data"));
  });
  it("completes short writes and fails when a write makes no progress", async () => {
    const proto = await fileHandlePrototype();
    const write = proto.write as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(proto, "write");
    spy.mockImplementationOnce(function (this: FileHandle, ...args: unknown[]) {
      const [bytes, offset, , position] = args;
      return write.call(this, bytes, offset, 2, position) as never;
    });
    const ref = await store.put(chunks("short write"));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await readText(store, ref.digest)).toBe("short write");

    spy.mockResolvedValueOnce({ bytesWritten: 0, buffer: "" });
    await expect(store.put(chunks("stuck"))).rejects.toMatchObject({
      code: "short_write",
    });
    expect(await store.stat(sha("stuck"))).toBeNull();
    expect(await stageNames()).toEqual([]);
  });
  it("does not publish when sync fails", async () => {
    const proto = await fileHandlePrototype();
    const handle = await store.begin();
    await handle.write(Buffer.from("unsynced"));
    vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("EIO"));
    await expect(store.finish(handle)).rejects.toThrow("EIO");
    await expect(store.finish(handle)).rejects.toThrow(StagedUploadClosedError);
    expect(await store.stat(sha("unsynced"))).toBeNull();
    expect(await stageNames()).toEqual([]);
  });
  it("keeps another instance's leased stage until it goes stale", async () => {
    const other = new LocalAttachmentStore({ rootDir: root });
    const handle = await store.begin();
    await backdateStages(STAGE_LEASE_MS - 60_000);
    const future = new Date(Date.now() + 60_000);
    expect(await other.cleanupStale()).toBe(0);
    expect(await other.cleanupStale({ before: future })).toBe(0);

    await backdateStages();
    await handle.write(Buffer.from("renewed"));
    expect(await other.cleanupStale()).toBe(0);
    const ref = await store.finish(handle);
    expect(await readText(other, ref.digest)).toBe("renewed");

    const expired = await store.begin();
    await expired.write(Buffer.from("expired"));
    await backdateStages();
    const older = new Date(Date.now() - 2 * STAGE_LEASE_MS);
    expect(await other.cleanupStale({ before: older })).toBe(0);
    expect(await store.cleanupStale()).toBe(0);
    expect(await other.cleanupStale()).toBe(1);
    await expect(store.finish(expired)).rejects.toThrow(
      StagedUploadClosedError,
    );
    expect(await store.stat(sha("expired"))).toBeNull();
  });
});
