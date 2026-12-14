import { AccessError } from "@furtherwork/core/access";
import { getRecord, reviseResearchRecord } from "@furtherwork/core/records";
import { parseInput } from "@furtherwork/db/operations";
import { appendRevisionInputSchema } from "@furtherwork/db/revisions";
import { getWebSql } from "../../../../server/db";
import {
  apiHandler,
  getAttachmentStore,
  queryValue,
  readAuthorizedDraft,
  readOperationId,
  readViewer,
} from "../../../../server/http";
import { json, readJson, requireAuth } from "../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { recordId: string };

export const GET = apiHandler<Params>(
  "records.get",
  async ({ request, params: { recordId } }) => {
    const record = await getRecord(getWebSql(), {
      viewerActorId: await readViewer(request),
      recordId,
      originId: queryValue(request, "originId"),
    });
    if (!record) throw new AccessError("not_found");
    return json({ record });
  },
);

export const POST = apiHandler<Params>(
  "records.revise",
  async ({ request, params: { recordId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const body = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, body.operationId);
    const draft = await readAuthorizedDraft(
      actorId,
      { ...body, operationId, recordId },
      (input) => parseInput(appendRevisionInputSchema, input),
    );
    const written = await reviseResearchRecord(getWebSql(), {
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
