import {
  type CreateProposalInput,
  createProposalFromRevision,
} from "@furtherwork/core/work";
import { getWebSql } from "../../../../../server/db";
import { apiHandler, readOperationId } from "../../../../../server/http";
import { json, readJson, requireAuth } from "../../../../../server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { projectId: string };

export const POST = apiHandler<Params>(
  "projects.proposals.create",
  async ({ request, params: { projectId } }) => {
    const { actorId } = (await requireAuth(request)).account;
    const payload = await readJson<Record<string, unknown>>(request);
    const operationId = readOperationId(request, payload.operationId);
    const input = {
      actorId,
      operationId,
      projectId,
      targetRef: payload.targetRef,
      proposalKind: payload.proposalKind,
      openIssueRef: payload.openIssueRef,
      title: payload.title,
      body: payload.body,
      test: payload.test,
      costEstimate: payload.costEstimate,
      visibility: payload.visibility,
      reuseTerms: payload.reuseTerms,
      provenance: payload.provenance,
    } as unknown as CreateProposalInput;
    const written = await createProposalFromRevision(getWebSql(), input);
    return json(
      { ...written, operationId },
      { status: written.replayed ? 200 : 201 },
    );
  },
);
