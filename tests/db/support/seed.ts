import {
  type RecordRevision,
  recordRevisionSchema,
} from "@furtherwork/contracts";
import type postgres from "postgres";

/** Deterministic seed for disposable test schemas only. No credentials. */

export const TEST_INSTALLATION_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_OWNER_ID = "22222222-2222-4222-8222-222222222222";
export const TEST_REVIEWER_ID = "33333333-3333-4333-8333-333333333333";
export const TEST_SECOND_OWNER_ID = "44444444-4444-4444-8444-444444444444";
export const TEST_AGENT_ID = "55555555-5555-4555-8555-555555555555";
export const TEST_PROJECT_ID = "66666666-6666-4666-8666-666666666666";
export const TEST_SECOND_PROJECT_ID = "77777777-7777-4777-8777-777777777777";
export const TEST_PROJECT_OPERATION_ID = "99999999-9999-4999-8999-999999999999";
export const TEST_SECOND_PROJECT_OPERATION_ID =
  "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const TEST_RECORD_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const TEST_REVISION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const TEST_RECORD_OPERATION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const REQUEST_SHA256 = "a".repeat(64);
const SEED_TIME = "2026-01-01T00:00:00Z";

/** The one sample pinned record: a root question revision in the primary project. */
export function sampleRevision(): RecordRevision {
  return recordRevisionSchema.parse({
    schemaVersion: 1,
    ref: {
      originId: TEST_INSTALLATION_ID,
      recordId: TEST_RECORD_ID,
      revisionId: TEST_REVISION_ID,
    },
    projectId: TEST_PROJECT_ID,
    operationId: TEST_RECORD_OPERATION_ID,
    parents: [],
    createdAt: SEED_TIME,
    contributors: [
      {
        type: "person",
        actor: { originId: TEST_INSTALLATION_ID, actorId: TEST_OWNER_ID },
        displayName: "Test Owner",
      },
    ],
    visibility: "public",
    reuseTerms: { type: "license", spdxId: "CC-BY-4.0" },
    provenance: { sources: [] },
    content: {
      kind: "question",
      title: "Seed question",
      body: "Deterministic sample question for disposable test schemas.",
    },
  });
}

/** Opens (done=false) or completes (done=true) one ledgered operation. */
async function operation(
  tx: postgres.TransactionSql,
  actorId: string,
  operationId: string,
  done: boolean,
): Promise<void> {
  if (!done)
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${actorId}, ${operationId}, ${REQUEST_SHA256})`;
  else
    await tx`update operations set completed_at = now(), response_status = 201
      where actor_id = ${actorId} and id = ${operationId}`;
}

/** Seeds an empty disposable schema; refuses `public`. Returns the sample revision. */
export async function seedDisposableTestSchema(
  sql: postgres.Sql,
): Promise<RecordRevision> {
  const [current] = await sql<
    { name: string | null }[]
  >`select current_schema() as name`;
  if (!current?.name || current.name === "public")
    throw new Error("disposable schema required, not public");
  const revision = sampleRevision();
  await sql.begin(async (tx) => {
    await tx`insert into installation (id) values (${TEST_INSTALLATION_ID})`;
    await tx`insert into actors (id, kind, display_name, owner_id) values
      (${TEST_OWNER_ID}, 'human', 'Test Owner', null),
      (${TEST_REVIEWER_ID}, 'human', 'Test Reviewer', null),
      (${TEST_SECOND_OWNER_ID}, 'human', 'Second Owner', null),
      (${TEST_AGENT_ID}, 'agent', 'Owner Agent', ${TEST_OWNER_ID})`;
    await operation(tx, TEST_OWNER_ID, TEST_PROJECT_OPERATION_ID, false);
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${TEST_PROJECT_ID}, ${TEST_INSTALLATION_ID}, 'Seed Project',
        'public', ${TEST_OWNER_ID}, ${TEST_PROJECT_OPERATION_ID})`;
    await operation(tx, TEST_OWNER_ID, TEST_PROJECT_OPERATION_ID, true);
    await operation(
      tx,
      TEST_SECOND_OWNER_ID,
      TEST_SECOND_PROJECT_OPERATION_ID,
      false,
    );
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${TEST_SECOND_PROJECT_ID}, ${TEST_INSTALLATION_ID},
        'Second Project', 'private', ${TEST_SECOND_OWNER_ID},
        ${TEST_SECOND_PROJECT_OPERATION_ID})`;
    await operation(
      tx,
      TEST_SECOND_OWNER_ID,
      TEST_SECOND_PROJECT_OPERATION_ID,
      true,
    );
    await tx`insert into memberships (project_id, actor_id, role) values
      (${TEST_PROJECT_ID}, ${TEST_OWNER_ID}, 'owner'),
      (${TEST_PROJECT_ID}, ${TEST_REVIEWER_ID}, 'reviewer'),
      (${TEST_SECOND_PROJECT_ID}, ${TEST_SECOND_OWNER_ID}, 'owner')`;
    await operation(tx, TEST_OWNER_ID, TEST_RECORD_OPERATION_ID, false);
    await tx`insert into records
      (origin_id, id, project_id, kind, current_revision_id)
      values (${TEST_INSTALLATION_ID}, ${TEST_RECORD_ID}, ${TEST_PROJECT_ID},
        'question', ${TEST_REVISION_ID})`;
    await tx`insert into record_revisions
      (document, write_actor_id, write_operation_id)
      values (${tx.json(revision as postgres.JSONValue)}, ${TEST_OWNER_ID},
        ${TEST_RECORD_OPERATION_ID})`;
    await operation(tx, TEST_OWNER_ID, TEST_RECORD_OPERATION_ID, true);
  });
  return revision;
}
