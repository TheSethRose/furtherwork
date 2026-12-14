import type { RecordKind } from "@furtherwork/contracts";
import {
  createResearchRecord,
  listProjectRecords,
} from "@furtherwork/core/records";
import { parseInput } from "@furtherwork/db/operations";
import { createRecordInputSchema } from "@furtherwork/db/revisions";
import { getWebSql } from "../../../../../server/db";
import {
  apiHandler,
  getAttachmentStore,
  queryNumber,
  queryValue,
  readAuthorizedDraft,
  readOperationId,
  readViewer,
} from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

export const GET = apiHandler<Params>(
  "projects.records.list",
  async ({ request, params: { projectId } }) => {
    const records = await listProjectRecords(getWebSql(), {
      viewerActorId: await readViewer(request),
      projectId,
      // The service rejects an unknown kind.
      kind: queryValue(request, "kind") as RecordKind | undefined,
      limit: queryNumber(request, "limit"),
    });
    return json({ records });
  },
);

export const POST = apiHandler<Params>(
  "projects.records.create",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const draft = await readAuthorizedDraft(
      actorId,
      { ...body, operationId, projectId },
      (input) => parseInput(createRecordInputSchema, input),
    );
    const written = await createResearchRecord(getWebSql(), {
      ...draft,
      actorId,
      store: getAttachmentStore(),
    });
    return json(
      { ...written, operationId },
      { status: written.replayed ? 200 : 201 },
    );
  },
);
