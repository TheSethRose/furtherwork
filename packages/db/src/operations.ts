import { createHash } from "node:crypto";
import {
  type Id,
  idSchema,
  type RevisionRef,
  type recordRevisionSchema,
} from "@furtherwork/contracts";
import postgres from "postgres";
import { z } from "zod";

export type Tx = postgres.TransactionSql;

const messages = {
  invalid_input: "Input is invalid",
  identity_rejected: "Identity cannot write",
  access_denied: "Target does not exist or access is denied",
  idempotency_conflict: "Operation ID was already used for another request",
  version_conflict: "Record has a newer revision",
  kind_changed: "A revision must keep the kind of its record",
  busy: "Concurrent writes collided; retry with the same operation ID",
  storage_failure: "Database rejected the write",
};

export type CommandErrorCode = keyof typeof messages;

interface CommandErrorDetails {
  issues?: { path: string; message: string }[];
  /** Set on version_conflict, after the caller passed the access check. */
  currentRevision?: RevisionRef;
  sqlState?: string;
  constraint?: string;
}

/** Never carries row data, SQL, or parameters. */
export class CommandError extends Error {
  override readonly name = "CommandError";
  constructor(
    readonly code: CommandErrorCode,
    readonly details: CommandErrorDetails = {},
  ) {
    super(messages[code]);
  }
}

/**
 * Set by the server from an authenticated session, never from a request body.
 * An agent's operator is read from the database.
 */
export const writeIdentitySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("person"), actorId: idSchema }),
  z.strictObject({
    type: z.literal("agent"),
    actorId: idSchema,
    model: z.string().regex(/\S/).max(300),
  }),
]);
export type WriteIdentity = z.infer<typeof writeIdentitySchema>;

export type Contributor = z.infer<
  typeof recordRevisionSchema
>["contributors"][number];

export interface Writer {
  originId: Id;
  contributor: Contributor;
}

/** PostgreSQL text and jsonb reject NUL and lone surrogates. */
function findBadText(value: unknown, path: PropertyKey[] = []): string | null {
  if (typeof value === "string") {
    return value.isWellFormed() && !value.includes("\0")
      ? null
      : path.join(".");
  }
  if (typeof value !== "object" || value === null) return null;
  for (const [key, child] of Object.entries(value)) {
    const found = findBadText(child, [...path, key]);
    if (found !== null) return found;
  }
  return null;
}

export function parseInput<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new CommandError("invalid_input", {
      issues: result.error.issues.map(({ path, message }) => ({
        path: path.join("."),
        message,
      })),
    });
  }
  const path = findBadText(result.data);
  if (path !== null) {
    throw new CommandError("invalid_input", {
      issues: [{ path, message: "Text contains NUL or invalid Unicode" }],
    });
  }
  return result.data;
}

/** SHA-256 of JSON with sorted keys, so key order never changes the digest. */
export function requestDigest(request: object): string {
  const json = JSON.stringify(request, (_key, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
  return createHash("sha256").update(json, "utf8").digest("hex");
}

/** Holds the identity rows, so a suspension waits for this write or stops it. */
async function resolveWriter(tx: Tx, identity: WriteIdentity): Promise<Writer> {
  const [installation] = await tx<{ id: Id }[]>`select id from installation`;
  if (!installation) throw new Error("Installation is not initialized");
  const rows = await tx<
    {
      id: Id;
      kind: string;
      displayName: string;
      ownerId: Id | null;
      suspended: boolean;
    }[]
  >`
    select id, kind, display_name as "displayName", owner_id as "ownerId",
      suspended_at is not null as suspended
    from actors
    where id = ${identity.actorId}
      or id = (select owner_id from actors where id = ${identity.actorId})
    order by id
    for share`;
  const actor = rows.find(({ id }) => id === identity.actorId);
  const kind = identity.type === "person" ? "human" : "agent";
  if (actor?.kind !== kind || rows.some(({ suspended }) => suspended)) {
    throw new CommandError("identity_rejected");
  }
  const originId = installation.id;
  const base = {
    actor: { originId, actorId: actor.id },
    displayName: actor.displayName,
  };
  if (identity.type === "person") {
    return { originId, contributor: { type: "person", ...base } };
  }
  if (actor.ownerId === null) throw new CommandError("identity_rejected");
  return {
    originId,
    contributor: {
      type: "agent",
      ...base,
      model: identity.model,
      operator: { originId, actorId: actor.ownerId },
    },
  };
}

function toCommandError(error: unknown): unknown {
  if (!(error instanceof postgres.PostgresError)) return error;
  const busy = ["40001", "40P01", "55P03"].includes(error.code);
  return new CommandError(busy ? "busy" : "storage_failure", {
    sqlState: error.code,
    ...(error.constraint_name && { constraint: error.constraint_name }),
  });
}

interface Operation<Scope, Receipt extends postgres.JSONValue, Result> {
  identity: WriteIdentity;
  operationId: Id;
  /** Everything that decides the outcome, including the command and targets. */
  request: object;
  /** Locks targets and checks access. Runs on replays too, before any answer. */
  authorize(tx: Tx, writer: Writer): Promise<Scope>;
  /** Returns the receipt stored in the ledger. */
  write(tx: Tx, writer: Writer, scope: Scope): Promise<Receipt>;
  /** Builds the result from immutable rows, so a replay equals the original. */
  load(tx: Tx, receipt: Receipt): Promise<Result>;
}

/**
 * Runs a write at most once per actor and operation ID, in one transaction.
 * A concurrent retry waits on the ledger key, then replays. A failure leaves no
 * ledger row, so the same ID can be tried again.
 */
export async function runOperation<
  Scope,
  Receipt extends postgres.JSONValue,
  Result,
>(
  sql: postgres.Sql,
  operation: Operation<Scope, Receipt, Result>,
): Promise<{ result: Result; replayed: boolean }> {
  const identity = parseInput(writeIdentitySchema, operation.identity);
  const { actorId } = identity;
  const { operationId } = operation;
  const digest = requestDigest(operation.request);
  const run = async (tx: Tx) => {
    const writer = await resolveWriter(tx, identity);
    const opened = await tx`
      insert into operations (actor_id, id, request_sha256)
      values (${actorId}, ${operationId}, ${digest})
      on conflict do nothing
      returning id`;
    const scope = await operation.authorize(tx, writer);
    if (opened.length === 0) {
      const [stored] = await tx<{ digest: string; receipt: Receipt }[]>`
        select request_sha256 as digest, response_body as receipt
        from operations where actor_id = ${actorId} and id = ${operationId}`;
      if (stored?.digest !== digest) {
        throw new CommandError("idempotency_conflict");
      }
      const result = await operation.load(tx, stored.receipt);
      return { result, replayed: true };
    }
    const receipt = await operation.write(tx, writer, scope);
    await tx`
      update operations set response_status = 201,
        response_body = ${tx.json(receipt)}, completed_at = now()
      where actor_id = ${actorId} and id = ${operationId}`;
    return { result: await operation.load(tx, receipt), replayed: false };
  };
  try {
    // A waiting retry must see what the first attempt committed.
    const outcome = await sql.begin("isolation level read committed", run);
    return outcome as { result: Result; replayed: boolean };
  } catch (error) {
    throw toCommandError(error);
  }
}
