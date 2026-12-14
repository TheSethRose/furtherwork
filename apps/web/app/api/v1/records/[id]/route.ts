import { type Id, idSchema } from "@furtherwork/contracts";
import { AccessError } from "@furtherwork/core/access";
import {
  getRecord,
  type RecordLink,
  reviseResearchRecord,
} from "@furtherwork/core/records";
import { CommandError, parseInput } from "@furtherwork/db/operations";
import { appendRevisionInputSchema } from "@furtherwork/db/revisions";
import { getWebSql } from "../../../../../server/db";
import {
  getAttachmentStore,
  invalidField,
  readAuthorizedDraft,
} from "../../../../../server/http";
import { json, readJson } from "../../../../../server/session";
import {
  findProjectId,
  readAsViewer,
  readId,
  requireLinkTargets,
  requireProjectFiles,
  requireV1Auth,
  v1Route,
  writeAs,
} from "../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { id: string };

const etag = (revisionId: Id) => `"${revisionId}"`;

export const GET = v1Route<Params>(
  "v1.records.get",
  async ({ request, params, auth }) => {
    const recordId = readId(params);
    const rawOrigin = new URL(request.url).searchParams.get("originId");
    const originId =
      rawOrigin !== null && rawOrigin !== ""
        ? idSchema.parse(rawOrigin)
        : undefined;
    const projectId = await findProjectId("records", recordId);
    if (!projectId) throw new AccessError("not_found");
    const record = await readAsViewer(
      auth,
      { projectId, actions: ["record.read"] },
      (viewerActorId) =>
        getRecord(getWebSql(), {
          viewerActorId,
          recordId,
          ...(originId !== undefined && { originId }),
        }),
    );
    if (!record) throw new AccessError("not_found");
    // Core shows links into every project the agent has a grant for.
    const inScope = ({ peerSummary }: RecordLink) =>
      auth?.kind !== "agent" || peerSummary.projectId === auth.projectId;
    const response = json({
      record: {
        ...record,
        outgoingLinks: record.outgoingLinks.filter(inScope),
        incomingLinks: record.incomingLinks.filter(inScope),
      },
    });
    response.headers.set("etag", etag(record.revision.ref.revisionId));
    return response;
  },
);

const bodySchema = appendRevisionInputSchema.omit({
  operationId: true,
  projectId: true,
  recordId: true,
});

/** The revision the edit started from, in `If-Match`, the body, or both. */
function readBase(request: Request, inBody: unknown): unknown {
  const header = request.headers.get("if-match")?.trim();
  if (!header) return inBody;
  const base = idSchema.safeParse(header.replace(/^"(.*)"$/, "$1")).data;
  if (base === undefined) {
    throw invalidField("if-match", "One exact revision ID is required");
  }
  if (inBody !== undefined && inBody !== base) {
    throw invalidField("baseRevisionId", "Must equal If-Match");
  }
  return base;
}

export const POST = v1Route<Params>(
  "v1.records.revise",
  async ({ request, params, requestId, auth }) => {
    requireV1Auth(auth);
    const recordId = readId(params);
    const projectId = await findProjectId("records", recordId);
    if (!projectId) throw new CommandError("access_denied");
    const result = await writeAs(
      { request, auth },
      { projectId, actions: ["record.revise"] },
      async (identity, operationId) => {
        const body = await readJson<Record<string, unknown>>(request);
        const baseRevisionId = readBase(request, body.baseRevisionId);
        const draft = await readAuthorizedDraft(
          identity.actorId,
          { ...body, baseRevisionId },
          (input) => ({
            ...parseInput(bodySchema, input),
            operationId,
            projectId,
            recordId,
          }),
        );
        await requireLinkTargets(
          auth,
          draft.links.map(({ to }) => to),
        );
        await requireProjectFiles(auth, draft.attachments);
        const written = await reviseResearchRecord(getWebSql(), {
          ...draft,
          identity,
          store: getAttachmentStore(),
        });
        return { ...written, operationId, requestId };
      },
    );
    const response = json(result, { status: result.replayed ? 200 : 201 });
    response.headers.set("etag", etag(result.revision.ref.revisionId));
    return response;
  },
);
