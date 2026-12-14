import type { RecordKind } from "@furtherwork/contracts";
import type { CreateRecordResponse } from "@furtherwork/contracts/http";
import {
  createResearchRecord,
  listProjectRecords,
} from "@furtherwork/core/records";
import { parseInput } from "@furtherwork/db/operations";
import { createRecordInputSchema } from "@furtherwork/db/revisions";
import { getWebSql } from "../../../../../../server/db";
import {
  getAttachmentStore,
  queryNumber,
  queryValue,
  readAuthorizedDraft,
} from "../../../../../../server/http";
import { json, readJson } from "../../../../../../server/session";
import {
  readAsViewer,
  readId,
  requireLinkTargets,
  requireProjectFiles,
  v1Route,
  writeAs,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { id: string };

/** The server sets the project and the operation. */
const bodySchema = createRecordInputSchema.omit({
  operationId: true,
  projectId: true,
});

export const GET = v1Route<Params>(
  "v1.projects.records.list",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const records = await readAsViewer(
      auth,
      { projectId, actions: ["project.read", "record.read"] },
      (viewerActorId) =>
        listProjectRecords(getWebSql(), {
          viewerActorId,
          projectId,
          // The service rejects an unknown kind.
          kind: queryValue(request, "kind") as RecordKind | undefined,
          limit: queryNumber(request, "limit"),
        }),
    );
    return json({ records });
  },
);

export const POST = v1Route<Params>(
  "v1.projects.records.create",
  async ({ request, params, requestId, auth }) => {
    const projectId = readId(params);
    const body = await writeAs(
      { request, auth },
      { projectId, actions: ["record.create"] },
      async (identity, operationId): Promise<CreateRecordResponse> => {
        const draft = await readAuthorizedDraft(
          identity.actorId,
          await readJson<Record<string, unknown>>(request),
          (input) => ({
            ...parseInput(bodySchema, input),
            operationId,
            projectId,
          }),
        );
        await requireLinkTargets(
          auth,
          draft.links.map(({ to }) => to),
        );
        await requireProjectFiles(auth, draft.attachments);
        const { revision, replayed } = await createResearchRecord(getWebSql(), {
          ...draft,
          identity,
          store: getAttachmentStore(),
        });
        return { revision, operationId, requestId, replayed };
      },
    );
    const response = json(body, { status: body.replayed ? 200 : 201 });
    if (!body.replayed) {
      response.headers.set(
        "location",
        `/api/v1/records/${body.revision.ref.recordId}/revisions`,
      );
    }
    return response;
  },
);
