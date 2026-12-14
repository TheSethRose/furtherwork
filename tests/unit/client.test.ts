import { describe, expect, test } from "vitest";
import {
  FurtherworkClient,
  FurtherworkClientError,
  IncompatibleServerError,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "../../packages/client/src/index";

const ID = "550e8400-e29b-41d4-a716-446655440000";
const OTHER_ID = "11111111-2222-4333-8444-555555555555";
const LOWERCASE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const BASE = "https://furtherwork.example";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  init: RequestInit;
}

type Responder = (call: Call, index: number) => Response | Promise<Response>;

/** A fetch stand-in that records exactly what left the client. */
function mockFetch(respond: Responder) {
  const calls: Call[] = [];
  const impl = async (input: string, init: RequestInit) => {
    const source = (init.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(source)) {
      headers[name.toLowerCase()] = String(value);
    }
    const call: Call = {
      url: input,
      method: init.method ?? "GET",
      headers,
      init,
    };
    calls.push(call);
    return respond(call, calls.length - 1);
  };
  return { impl, calls };
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const failure = (
  status: number,
  code: string,
  options: { retryable?: boolean; headers?: Record<string, string> } = {},
) =>
  json(
    {
      code,
      message: code,
      requestId: OTHER_ID,
      retryable: options.retryable ?? false,
    },
    status,
    options.headers ?? {},
  );

const META = {
  installationId: ID,
  protocolVersion: "1",
  supportedProtocolVersions: ["1"],
  capabilities: ["search"],
  authModes: ["bearer_agent"],
};

const RECORD_BODY = {
  content: { kind: "question", title: "Why", body: "Because" },
  visibility: "public",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
};

const settled = async <Value>(promise: Promise<Value>) => {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
};

describe("protocol compatibility", () => {
  test("a server that speaks only protocol 99 is refused", async () => {
    const { impl, calls } = mockFetch(() =>
      json({
        ...META,
        protocolVersion: "99",
        supportedProtocolVersions: ["99"],
      }),
    );
    const client = new FurtherworkClient({ baseUrl: BASE, fetchImpl: impl });
    const { error } = await settled(client.checkCompatibility());
    expect(error).toBeInstanceOf(IncompatibleServerError);
    expect(error).toMatchObject({
      code: "incompatible_protocol_version",
      retryable: false,
      serverProtocolVersion: "99",
    });
    expect(calls.map(({ url }) => url)).toEqual([`${BASE}/api/v1/meta`]);
  });

  test("an overlapping protocol version is accepted", async () => {
    const { impl, calls } = mockFetch(() =>
      json({
        ...META,
        protocolVersion: "99",
        supportedProtocolVersions: ["99", ...SUPPORTED_PROTOCOL_VERSIONS],
      }),
    );
    const client = new FurtherworkClient({ baseUrl: BASE, fetchImpl: impl });
    expect(await client.checkCompatibility()).toMatchObject({
      protocolVersion: "99",
      supportedProtocolVersions: ["99", "1"],
    });
    expect(calls).toHaveLength(1);
  });
});

describe("origin safety", () => {
  test("a cross-origin redirect is refused and the token never leaves", async () => {
    const { impl, calls } = mockFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        }),
    );
    const client = new FurtherworkClient({
      baseUrl: BASE,
      token: "agent-token",
      fetchImpl: impl,
    });
    const { error } = await settled(client.listProjects());
    expect(error).toBeInstanceOf(FurtherworkClientError);
    expect(error).toMatchObject({
      code: "cross_origin_redirect_blocked",
      status: 302,
      retryable: false,
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.init.redirect).toBe("manual");
    expect(call?.init.credentials).toBe("omit");
    expect(new URL(call?.url ?? "").origin).toBe(BASE);
    // The redirect target was never requested, so the token was never sent there.
    expect(calls.some(({ url }) => url.includes("evil.example"))).toBe(false);
  });

  test.each([
    "http://furtherwork.example",
    "https://user:pass@furtherwork.example",
    "https://furtherwork.example/api",
    "https://furtherwork.example/?x=1",
    "ftp://furtherwork.example",
    "not-a-url",
  ])("baseUrl %j is refused", (baseUrl) => {
    expect(() => new FurtherworkClient({ baseUrl })).toThrowError(
      expect.objectContaining({ code: "invalid_base_url" }),
    );
  });

  test.each([
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "https://furtherwork.example",
  ])("baseUrl %j is accepted", (baseUrl) => {
    expect(new FurtherworkClient({ baseUrl }).origin).toBe(
      new URL(baseUrl).origin,
    );
  });
});

describe("idempotency", () => {
  test("one key survives retryable 503 answers and is lowercase", async () => {
    const { impl, calls } = mockFetch((_call, index) =>
      index === 0
        ? failure(503, "service_unavailable", {
            retryable: true,
            headers: { "retry-after": "0" },
          })
        : json({ ok: true }),
    );
    const client = new FurtherworkClient({
      baseUrl: BASE,
      token: "agent-token",
      maxRetries: 2,
      fetchImpl: impl,
    });
    await expect(client.createRecord(ID, RECORD_BODY)).resolves.toEqual({
      ok: true,
    });
    expect(calls).toHaveLength(2);
    const keys = calls.map(({ headers }) => headers["idempotency-key"]);
    expect(keys[0]).toMatch(LOWERCASE_UUID);
    expect(keys[1]).toBe(keys[0]);
    // One logical call keeps one request ID across its retries.
    expect(calls[1]?.headers["x-request-id"]).toBe(
      calls[0]?.headers["x-request-id"],
    );
  });

  test("a read is retried but never carries an idempotency key", async () => {
    const { impl, calls } = mockFetch(() =>
      failure(500, "internal_error", {
        retryable: true,
        headers: { "retry-after": "0" },
      }),
    );
    const client = new FurtherworkClient({
      baseUrl: BASE,
      maxRetries: 1,
      fetchImpl: impl,
    });
    await expect(client.listProjects()).rejects.toMatchObject({
      code: "internal_error",
      retryable: true,
    });
    expect(calls).toHaveLength(2);
    expect(calls.every(({ headers }) => !("idempotency-key" in headers))).toBe(
      true,
    );
  });

  test.each([
    [400, "validation_failed"],
    [403, "forbidden"],
    [409, "version_conflict"],
  ])("a %i answer is never retried", async (status, code) => {
    const { impl, calls } = mockFetch(() => failure(status, code));
    const client = new FurtherworkClient({
      baseUrl: BASE,
      maxRetries: 3,
      fetchImpl: impl,
    });
    await expect(client.createRecord(ID, RECORD_BODY)).rejects.toMatchObject({
      status,
      code,
      retryable: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers["idempotency-key"]).toMatch(LOWERCASE_UUID);
  });

  test("a conflict keeps the revision a caller has to build on", async () => {
    const currentRevision = {
      originId: ID,
      recordId: OTHER_ID,
      revisionId: ID,
    };
    const { impl } = mockFetch(() =>
      json(
        {
          code: "version_conflict",
          message: "Stale base revision",
          requestId: OTHER_ID,
          retryable: false,
          currentRevision,
        },
        409,
      ),
    );
    const client = new FurtherworkClient({ baseUrl: BASE, fetchImpl: impl });
    await expect(
      client.reviseRecord(OTHER_ID, { baseRevisionId: ID }),
    ).rejects.toMatchObject({ code: "version_conflict", currentRevision });
  });
});

describe("cancellation", () => {
  test("an already-aborted signal sends nothing", async () => {
    const { impl, calls } = mockFetch(() => json({ projects: [] }));
    const client = new FurtherworkClient({ baseUrl: BASE, fetchImpl: impl });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.listProjects({ signal: controller.signal }),
    ).rejects.toMatchObject({ code: "aborted", retryable: false });
    expect(calls).toHaveLength(0);
  });

  test("aborting in flight rejects cleanly without retrying", async () => {
    const { impl, calls } = mockFetch((call) => {
      const signal = call.init.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        const stop = () =>
          reject(new DOMException("The operation was aborted", "AbortError"));
        if (signal.aborted) {
          stop();
          return;
        }
        signal.addEventListener("abort", stop, { once: true });
      });
    });
    const client = new FurtherworkClient({
      baseUrl: BASE,
      maxRetries: 2,
      fetchImpl: impl,
    });
    const controller = new AbortController();
    const pending = client.getMeta({ signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "aborted",
      status: 0,
      retryable: false,
    });
    expect(calls).toHaveLength(1);
  });

  test("aborting during a retry wait ends the call", async () => {
    const { impl, calls } = mockFetch(() =>
      failure(429, "rate_limited", {
        retryable: true,
        headers: { "retry-after": "30" },
      }),
    );
    const client = new FurtherworkClient({
      baseUrl: BASE,
      maxRetries: 3,
      fetchImpl: impl,
    });
    const controller = new AbortController();
    const pending = client.getMeta({ signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(calls).toHaveLength(1);
  });

  test("retry-after is reported so a caller can wait", async () => {
    const { impl } = mockFetch(() =>
      failure(503, "service_unavailable", {
        retryable: true,
        headers: { "retry-after": "7" },
      }),
    );
    const client = new FurtherworkClient({
      baseUrl: BASE,
      maxRetries: 0,
      fetchImpl: impl,
    });
    await expect(client.getMeta()).rejects.toMatchObject({
      status: 503,
      retryable: true,
      retryAfterSeconds: 7,
    });
  });
});
