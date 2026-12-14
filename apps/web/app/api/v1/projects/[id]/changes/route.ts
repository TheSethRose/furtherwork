import type { Id, RecordKind, RevisionRef } from "@furtherwork/contracts";
import { listRecordRevisionsQuerySchema } from "@furtherwork/contracts/http";
import {
  type AccessAction,
  AccessError,
  authorizeDbAction,
} from "@furtherwork/core/access";
import { parseInput } from "@furtherwork/db/operations";
import { getWebSql } from "../../../../../../server/db";
import { queryValue } from "../../../../../../server/http";
import { json } from "../../../../../../server/session";
import {
  readAsViewer,
  readId,
  V1Error,
  v1Route,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Change {
  seq: number;
  type: string;
  revisionRef: RevisionRef | null;
  recordKind: RecordKind | null;
  taskId: Id | null;
  reviewId: Id | null;
  actorId: Id;
  createdAt: Date;
}

const limitSchema = listRecordRevisionsQuerySchema.pick({ limit: true });

const badCursor = (status: 400 | 410, projectId: Id, latestSeq: number) =>
  new V1Error(
    "validation_failed",
    `Cursor expired or invalid; resync from GET /api/v1/projects/${projectId}/records and restart from latest cursor`,
    { status, extra: { recovery: { action: "resync", latestSeq } } },
  );

/**
 * Oldest first. A cursor is the last sequence number a client has seen, so
 * `latestSeq` is one too. Access is checked on every read, so a change shows or
 * hides as rights do.
 */
export const GET = v1Route<{ id: string }>(
  "v1.projects.changes.list",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const cursor = queryValue(request, "cursor");
    const { limit = 50 } = parseInput(limitSchema, {
      limit: queryValue(request, "limit"),
    });
    const page = await readAsViewer(
      auth,
      { projectId, actions: ["project.read"] },
      (actorId) =>
        getWebSql().begin("isolation level read committed", async (tx) => {
          const may = async (
            action: AccessAction,
            recordVisibility?: "public" | "private",
          ) =>
            (
              await authorizeDbAction(tx, {
                actorId,
                action,
                projectId,
                ...(auth?.kind === "agent" && { grantId: auth.grantId }),
                ...(recordVisibility && { recordVisibility }),
              })
            ).allowed;
          // This also locks the project row, so no change is added meanwhile.
          if (!(await may("project.read"))) throw new AccessError("not_found");
          const readable: string[] = [];
          for (const visibility of ["public", "private"] as const) {
            if (await may("record.read", visibility)) readable.push(visibility);
          }
          const [range] = await tx<{ latest: number; oldest: number }[]>`
            select p.last_change_seq::float8 as latest,
              coalesce((select min(c.seq) from project_changes c
                where c.project_id = p.id), p.last_change_seq + 1
              )::float8 as oldest
            from projects p where p.id = ${projectId}`;
          if (!range) throw new AccessError("not_found");
          const { latest, oldest } = range;
          if (cursor !== undefined && !/^\d{1,15}$/.test(cursor)) {
            throw badCursor(400, projectId, latest);
          }
          const after = cursor === undefined ? 0 : Number(cursor);
          if (cursor !== undefined && (after > latest || after < oldest - 1)) {
            throw badCursor(410, projectId, latest);
          }
          const rows = await tx<Change[]>`
            select c.seq::float8 as seq, c.type,
              r.document -> 'ref' as "revisionRef", r.kind as "recordKind",
              c.task_id as "taskId", c.review_id as "reviewId",
              c.write_actor_id as "actorId", c.created_at as "createdAt"
            from project_changes c
            left join record_revisions r
              on r.origin_id = c.revision_origin_id and r.id = c.revision_id
            where c.project_id = ${projectId} and c.seq > ${after}
              and (c.revision_id is null
                or r.visibility = any(${readable}::text[]))
            order by c.seq limit ${limit + 1}`;
          const changes = rows.slice(0, limit);
          const hasMore = rows.length > limit;
          // On the last page, this steps past changes the viewer cannot see.
          const next = hasMore ? (changes.at(-1)?.seq ?? after) : latest;
          return {
            changes,
            pageInfo: { nextCursor: String(next), hasMore, limit },
          };
        }),
    );
    return json(page);
  },
);
