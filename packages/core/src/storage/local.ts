import { createHash, type Hash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  stat,
  unlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  AttachmentNotFoundError,
  type AttachmentRef,
  type AttachmentStore,
  AttachmentStoreError,
  assertSha256Digest,
  type BeginOptions,
  type CleanupOptions,
  DigestMismatchError,
  type PutOptions,
  SizeLimitExceededError,
  type StagedUpload,
  StagedUploadClosedError,
  UnknownStagedUploadError,
} from "./index";
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
/**
 * Inactivity lease on a staged upload. Creating or writing a stage refreshes its
 * mtime, and cleanup in any process on the same volume honors that lease.
 */
export const STAGE_LEASE_MS = 24 * 60 * 60 * 1000;
const STAGE_RE = /^[0-9a-f-]{36}\.part$/;
const DIR_OPTS = { recursive: true, mode: 0o700 } as const;
interface StageState {
  owner: LocalAttachmentStore;
  path: string;
  file: FileHandle | null;
  hash: Hash;
  byteLength: number;
  reservedBytes: number;
  maxBytes: number;
  status: "open" | "finished" | "closed";
  ref: AttachmentRef | null;
  tail: Promise<unknown>;
}
const stages = new WeakMap<StagedUpload, StageState>();
const codeOf = (e: unknown): unknown =>
  typeof e === "object" && e ? (e as { code?: unknown }).code : undefined;
function limitOf(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new AttachmentStoreError("invalid_limit", "bad maxBytes");
  return value;
}
export interface LocalAttachmentStoreOptions {
  rootDir: string;
  maxBytes?: number;
}
export class LocalAttachmentStore implements AttachmentStore {
  readonly #root: string;
  readonly #maxBytes: number;
  readonly #active = new Set<string>();
  constructor(options: LocalAttachmentStoreOptions) {
    if (typeof options?.rootDir !== "string" || !options.rootDir)
      throw new AttachmentStoreError("invalid_root", "rootDir is required");
    this.#root = resolve(options.rootDir);
    this.#maxBytes =
      options.maxBytes === undefined
        ? DEFAULT_MAX_BYTES
        : limitOf(options.maxBytes);
  }
  #staging = () => join(this.#root, "staging");
  #objects = () => join(this.#root, "objects");
  #target = (digest: string) =>
    join(this.#objects(), digest.slice(0, 2), digest);
  async #dirs(): Promise<void> {
    await mkdir(this.#staging(), DIR_OPTS);
    await mkdir(this.#objects(), DIR_OPTS);
  }
  async #unlinkQuiet(path: string): Promise<void> {
    await unlink(path).catch((e: unknown) => {
      if (codeOf(e) !== "ENOENT") throw e;
    });
  }
  #limit(override?: number): number {
    return override === undefined
      ? this.#maxBytes
      : Math.min(this.#maxBytes, limitOf(override));
  }
  #handleFor(handle: StagedUpload): StageState {
    const state = stages.get(handle);
    if (!state || state.owner !== this) throw new UnknownStagedUploadError();
    return state;
  }
  async #close(state: StageState): Promise<void> {
    const file = state.file;
    state.file = null;
    if (file) await file.close().catch(() => undefined);
  }
  async #discard(state: StageState): Promise<void> {
    await this.#close(state);
    this.#active.delete(state.path);
    await this.#unlinkQuiet(state.path);
  }
  async #fail(state: StageState, error: unknown): Promise<never> {
    state.status = "closed";
    await this.#discard(state).catch(() => undefined);
    throw error;
  }
  #enqueue<T>(state: StageState, operation: () => Promise<T>): Promise<T> {
    const run = state.tail.then(operation);
    state.tail = run.catch(() => undefined);
    return run;
  }
  async begin(options?: BeginOptions): Promise<StagedUpload> {
    const maxBytes = this.#limit(options?.maxBytes);
    await this.#dirs();
    const path = join(this.#staging(), `${randomUUID()}.part`);
    const state: StageState = {
      owner: this,
      path,
      file: await open(path, "wx", 0o600),
      hash: createHash("sha256"),
      byteLength: 0,
      reservedBytes: 0,
      maxBytes,
      status: "open",
      ref: null,
      tail: Promise.resolve(),
    };
    const handle: StagedUpload = Object.freeze({
      write: (c: Uint8Array) => this.#write(state, c),
      abort: () => this.#abort(state),
    });
    stages.set(handle, state);
    this.#active.add(path);
    return handle;
  }
  async #write(state: StageState, chunk: Uint8Array): Promise<void> {
    if (state.status !== "open") throw new StagedUploadClosedError();
    if (!(chunk instanceof Uint8Array))
      throw new AttachmentStoreError("invalid_chunk", "chunk must be bytes");
    // Reserve before copying so queued chunks never hold more than maxBytes.
    const fits = state.reservedBytes + chunk.byteLength <= state.maxBytes;
    const bytes = fits ? Buffer.from(chunk) : null;
    if (bytes) state.reservedBytes += bytes.byteLength;
    return this.#enqueue(state, async () => {
      if (state.status !== "open" || !state.file)
        throw new StagedUploadClosedError();
      try {
        if (!bytes) throw new SizeLimitExceededError(state.maxBytes);
        await this.#append(state, state.file, bytes);
      } catch (e) {
        await this.#fail(state, e);
      }
    });
  }
  async #append(
    state: StageState,
    file: FileHandle,
    bytes: Buffer,
  ): Promise<void> {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await file.write(
        bytes,
        offset,
        bytes.byteLength - offset,
        state.byteLength + offset,
      );
      if (bytesWritten <= 0)
        throw new AttachmentStoreError("short_write", "write made no progress");
      offset += bytesWritten;
    }
    state.hash.update(bytes);
    state.byteLength += bytes.byteLength;
  }
  #abort(state: StageState): Promise<void> {
    return this.#enqueue(state, async () => {
      if (state.status !== "open") return;
      state.status = "closed";
      await this.#discard(state);
    });
  }
  async abort(handle: StagedUpload): Promise<void> {
    await this.#abort(this.#handleFor(handle));
  }
  async finish(
    handle: StagedUpload,
    expectedDigest?: string,
  ): Promise<AttachmentRef> {
    const state = this.#handleFor(handle);
    if (expectedDigest !== undefined) assertSha256Digest(expectedDigest);
    return this.#enqueue(state, async () => {
      if (state.ref) {
        if (expectedDigest !== undefined && expectedDigest !== state.ref.digest)
          throw new DigestMismatchError();
        return state.ref;
      }
      if (state.status !== "open" || !state.file)
        throw new StagedUploadClosedError();
      try {
        return await this.#publish(state, state.file, expectedDigest);
      } catch (e) {
        return await this.#fail(state, e);
      }
    });
  }
  async #sizeAt(path: string): Promise<number | null> {
    return stat(path).then(
      (s) => (s.isFile() ? s.size : null),
      () => null,
    );
  }
  async #publish(
    state: StageState,
    file: FileHandle,
    expected?: string,
  ): Promise<AttachmentRef> {
    await file.sync();
    await this.#close(state);
    const digest = state.hash.digest("hex");
    const ref = Object.freeze({ digest, byteLength: state.byteLength });
    if (expected !== undefined && expected !== digest)
      throw new DigestMismatchError();
    await this.#dirs();
    const target = this.#target(digest);
    await mkdir(join(this.#objects(), digest.slice(0, 2)), DIR_OPTS);
    let stored = false;
    for (let i = 0; i < 4 && !stored; i++) {
      try {
        await link(state.path, target);
        stored = true;
      } catch (e) {
        const code = codeOf(e);
        if (code !== "EEXIST" && code !== "ENOENT") throw e;
        const size = await this.#sizeAt(target);
        if (size === state.byteLength) stored = true;
        else if (size !== null)
          throw new AttachmentStoreError(
            "existing_mismatch",
            "bad existing object",
          );
        else if (code === "ENOENT" && (await this.#sizeAt(state.path)) === null)
          throw new StagedUploadClosedError();
      }
    }
    if (!stored) throw new StagedUploadClosedError();
    this.#active.delete(state.path);
    state.status = "finished";
    state.ref = ref;
    // The object is already published; cleanup reclaims a leftover stage link.
    await this.#unlinkQuiet(state.path).catch(() => undefined);
    return ref;
  }
  async put(
    input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    options?: PutOptions,
  ): Promise<AttachmentRef> {
    if (options?.expectedDigest !== undefined)
      assertSha256Digest(options.expectedDigest);
    const handle = await this.begin({ maxBytes: options?.maxBytes });
    const check = () => {
      if (options?.signal?.aborted)
        throw new AttachmentStoreError("aborted", "upload aborted");
    };
    try {
      for await (const chunk of input) {
        check();
        await handle.write(chunk);
      }
      check();
      return await this.finish(handle, options?.expectedDigest);
    } catch (e) {
      await handle.abort().catch(() => undefined);
      throw e;
    }
  }
  async read(digest: string): Promise<AsyncIterable<Uint8Array>> {
    const path = this.#target(assertSha256Digest(digest));
    if ((await this.#sizeAt(path)) === null)
      throw new AttachmentNotFoundError();
    return createReadStream(path);
  }
  async stat(digest: string): Promise<AttachmentRef | null> {
    const valid = assertSha256Digest(digest);
    const size = await this.#sizeAt(this.#target(valid));
    return size === null ? null : { digest: valid, byteLength: size };
  }
  async cleanupStale(options?: CleanupOptions): Promise<number> {
    const leaseCutoff = Date.now() - STAGE_LEASE_MS;
    const before = options?.before?.getTime() ?? leaseCutoff;
    if (!Number.isFinite(before))
      throw new AttachmentStoreError("invalid_cutoff", "bad before date");
    const cutoff = Math.min(before, leaseCutoff);
    await this.#dirs();
    let removed = 0;
    for (const name of await readdir(this.#staging())) {
      if (!STAGE_RE.test(name)) continue;
      const path = join(this.#staging(), name);
      if (this.#active.has(path)) continue;
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.mtimeMs > cutoff) continue;
      await this.#unlinkQuiet(path);
      removed++;
    }
    return removed;
  }
}
