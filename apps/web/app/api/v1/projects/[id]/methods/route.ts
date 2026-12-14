import {
  listProjectMethods,
  type PublishMethodInput,
  publishMethod,
} from "@furtherwork/core/methods";
import { getWebSql } from "../../../../../../server/db";
import { json, readJson } from "../../../../../../server/session";
import {
  pickFields,
  readAsViewer,
  readId,
  requireLinkTargets,
  v1Route,
  writeAs,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { id: string };

export const GET = v1Route<Params>(
  "v1.projects.methods.list",
  async ({ params, auth }) => {
    const projectId = readId(params);
    const methods = await readAsViewer(
      auth,
      { projectId, actions: ["project.read", "record.read"] },
      (viewerActorId) =>
        listProjectMethods(getWebSql(), { viewerActorId, projectId }),
    );
    return json({ methods });
  },
);

export const POST = v1Route<Params>(
  "v1.projects.methods.publish",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const result = await writeAs(
      { request, auth },
      { projectId, actions: ["record.create"] },
      async (identity, operationId) => {
        const fields = pickFields(await readJson(request), [
          "title",
          "body",
          "purpose",
          "inputShape",
          "preservedProperties",
          "assumptions",
          "failureConditions",
          "fieldNames",
          "visibility",
          "reuseTerms",
          "provenance",
          "links",
          "baseRecordId",
          "baseRevisionId",
        ]);
        const links = Array.isArray(fields.links) ? fields.links : [];
        await requireLinkTargets(
          auth,
          links.map((link) =>
            link && typeof link === "object"
              ? (link as { to?: unknown }).to
              : undefined,
          ),
        );
        const sql = getWebSql();
        // Core does not say when it repeats a stored answer.
        const earlier = await sql`
          select from operations where actor_id = ${identity.actorId}
            and id = ${operationId} and completed_at is not null`;
        const input = {
          ...fields,
          actorId: identity.actorId,
          identity,
          operationId,
          projectId,
        };
        const published = await publishMethod(
          sql,
          input as unknown as PublishMethodInput,
        );
        return { ...published, operationId, replayed: earlier.length > 0 };
      },
    );
    return json(result, { status: result.replayed ? 200 : 201 });
  },
);
