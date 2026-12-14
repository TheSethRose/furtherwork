import { revisionRefSchema } from "@furtherwork/contracts";
import {
  type CreateProposalInput,
  createProposalFromRevision,
} from "@furtherwork/core/work";
import { parseInput } from "@furtherwork/db/operations";
import { getWebSql } from "../../../../../../server/db";
import { json, readJson } from "../../../../../../server/session";
import {
  pickFields,
  readId,
  requireLinkTargets,
  v1Route,
  writeAs,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = v1Route<{ id: string }>(
  "v1.projects.proposals.create",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const created = await writeAs(
      { request, auth },
      { projectId, actions: ["record.create", "revision.link"] },
      async (identity, operationId) => {
        const fields = pickFields(await readJson(request), [
          "targetRef",
          "proposalKind",
          "openIssueRef",
          "title",
          "body",
          "test",
          "costEstimate",
          "visibility",
          "reuseTerms",
          "provenance",
        ]);
        // Core reads the target before it validates anything.
        const targetRef = parseInput(revisionRefSchema, fields.targetRef);
        await requireLinkTargets(auth, [targetRef, fields.openIssueRef]);
        const input = { ...fields, identity, operationId, projectId };
        const written = await createProposalFromRevision(
          getWebSql(),
          input as unknown as CreateProposalInput,
        );
        return { ...written, operationId };
      },
    );
    return json(created, { status: created.replayed ? 200 : 201 });
  },
);
