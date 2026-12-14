import {
  type RecordCorrectionInput,
  recordCorrection,
} from "@furtherwork/core/corrections";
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
  "v1.projects.corrections.record",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const recorded = await writeAs(
      { request, auth },
      { projectId, actions: ["project.read", "record.read", "record.revise"] },
      async (identity, operationId) => {
        const fields = pickFields(await readJson(request), [
          "targetRef",
          "content",
          "visibility",
          "reuseTerms",
          "provenance",
          "links",
          "note",
          "taskId",
          "reviewId",
        ]);
        const links = Array.isArray(fields.links) ? fields.links : [];
        await requireLinkTargets(
          auth,
          links.map((link) => link?.to),
        );
        const input = { ...fields, identity, operationId, projectId };
        const correction = await recordCorrection(
          getWebSql(),
          input as unknown as RecordCorrectionInput,
        );
        return { ...correction, operationId };
      },
    );
    return json(recorded, { status: recorded.replayed ? 200 : 201 });
  },
);
