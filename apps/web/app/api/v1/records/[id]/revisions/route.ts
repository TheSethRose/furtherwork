import {
  type ListRecordRevisionsResponse,
  listRecordRevisionsQuerySchema,
} from "@furtherwork/contracts/http";
import { AccessError } from "@furtherwork/core/access";
import { listRecordRevisions } from "@furtherwork/core/records";
import { parseInput } from "@furtherwork/db/operations";
import { getWebSql } from "../../../../../../server/db";
import { json } from "../../../../../../server/session";
import {
  findProjectId,
  readAsViewer,
  readId,
  requireV1Auth,
  v1Route,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = v1Route<{ id: string }>(
  "v1.records.revisions.list",
  async ({ request, params, auth }) => {
    requireV1Auth(auth);
    const recordId = readId(params);
    const query = parseInput(
      listRecordRevisionsQuerySchema,
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const projectId = await findProjectId("records", recordId);
    if (!projectId) throw new AccessError("not_found");
    const page = await readAsViewer(
      auth,
      { projectId, actions: ["record.read"] },
      (viewerActorId) =>
        listRecordRevisions(getWebSql(), { viewerActorId, recordId, ...query }),
    );
    if (!page) throw new AccessError("not_found");
    const { revisions, pageInfo } = page;
    const body: ListRecordRevisionsResponse = { recordId, revisions, pageInfo };
    return json(body);
  },
);
