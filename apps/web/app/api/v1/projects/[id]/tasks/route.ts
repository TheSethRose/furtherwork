import {
  type CreateTaskInput,
  createTask,
  listWorkQueue,
} from "@furtherwork/core/work";
import { getWebSql } from "../../../../../../server/db";
import { queryNumber, queryValue } from "../../../../../../server/http";
import { json, readJson } from "../../../../../../server/session";
import {
  pickFields,
  readAsViewer,
  readId,
  v1Route,
  writeAs,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Params = { id: string };
type QueueQuery = Parameters<typeof listWorkQueue>[1];

export const GET = v1Route<Params>(
  "v1.projects.tasks.list",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const tasks = await readAsViewer(
      auth,
      { projectId, actions: ["project.read", "record.read"] },
      (viewerActorId) =>
        listWorkQueue(getWebSql(), {
          viewerActorId,
          projectId,
          topic: queryValue(request, "topic"),
          maxMinutes: queryNumber(request, "maxMinutes"),
          skill: queryValue(request, "skill"),
          ownerActorId: queryValue(request, "ownerActorId"),
          // The service rejects an unknown availability.
          availability: queryValue(
            request,
            "availability",
          ) as QueueQuery["availability"],
          limit: queryNumber(request, "limit"),
        }),
    );
    return json({ tasks });
  },
);

export const POST = v1Route<Params>(
  "v1.projects.tasks.create",
  async ({ request, params, auth }) => {
    const projectId = readId(params);
    const created = await writeAs(
      { request, auth },
      { projectId, actions: ["task.claim", "record.read"] },
      async (identity, operationId) => {
        const fields = pickFields(await readJson(request), [
          "title",
          "baseRevisionRef",
          "proposalRef",
          "exclusive",
          "topic",
          "estimatedMinutes",
          "skill",
        ]);
        const input = { ...fields, identity, operationId, projectId };
        const task = await createTask(
          getWebSql(),
          input as unknown as CreateTaskInput,
        );
        return { ...task, operationId };
      },
    );
    return json(created, { status: created.replayed ? 200 : 201 });
  },
);
