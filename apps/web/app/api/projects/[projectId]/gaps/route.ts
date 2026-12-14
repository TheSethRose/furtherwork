import {
  type CreateGapInput,
  createGapFromRevision,
} from "@furtherwork/core/work";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

export const POST = apiHandler<Params>(
  "projects.gaps.create",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const payload = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, payload.operationId);
    const input = {
      actorId,
      operationId,
      projectId,
      targetRef: payload.targetRef,
      title: payload.title,
      body: payload.body,
      visibility: payload.visibility,
      reuseTerms: payload.reuseTerms,
      provenance: payload.provenance,
      resolvedWhen: payload.resolvedWhen,
    } as unknown as CreateGapInput;
    const written = await createGapFromRevision(getWebSql(), input);
    return json(
      { ...written, operationId },
      { status: written.replayed ? 200 : 201 },
    );
  },
);
