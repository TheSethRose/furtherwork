import type { AccessAction } from "@furtherwork/core/access";
import {
  checkpointTaskWork,
  claimTaskWork,
  expireTaskClaim,
  releaseTaskClaim,
  renewTaskClaim,
  submitTaskWork,
} from "@furtherwork/core/work";
import { CommandError } from "@furtherwork/db/operations";
import { getWebSql } from "../../../../../../server/db";
import { json, readJson } from "../../../../../../server/session";
import {
  findProjectId,
  pickFields,
  readId,
  requireV1Auth,
  V1Error,
  v1Route,
  writeAs,
} from "../../../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Sql = ReturnType<typeof getWebSql>;
interface Command {
  fields: string[];
  actions: AccessAction[];
  run(input: object): Promise<object>;
}

const command = <Input>(
  run: (sql: Sql, input: Input) => Promise<object>,
  fields: string[],
  actions: AccessAction[] = ["task.claim"],
): Command => ({
  fields,
  actions,
  run: (input) => run(getWebSql(), input as Input),
});

const held = ["reservationId", "expectedGeneration"];
const work = [...held, "content", "visibility", "reuseTerms", "provenance"];
const saves: AccessAction[] = ["task.claim", "record.revise"];

const commands = new Map([
  ["claim", command(claimTaskWork, ["leaseSeconds", "resumeIfExpired"])],
  ["renew", command(renewTaskClaim, [...held, "extendSeconds"])],
  ["release", command(releaseTaskClaim, held)],
  ["expire", command(expireTaskClaim, ["reservationId"])],
  ["checkpoint", command(checkpointTaskWork, [...work, "note"], saves)],
  ["submit", command(submitTaskWork, [...work, "basedOnRevisionId"], saves)],
]);

export const POST = v1Route<{ id: string; action: string }>(
  "v1.tasks.act",
  async ({ request, params: { id, action }, auth }) => {
    requireV1Auth(auth);
    const taskId = readId({ id });
    const found = commands.get(action);
    if (!found) throw new V1Error("not_found", "Unknown task action");
    const projectId = await findProjectId("tasks", taskId);
    if (!projectId) throw new CommandError("access_denied");
    const kind = action === "submit" ? "submission" : "request";
    const result = await writeAs(
      { request, auth },
      { projectId, actions: found.actions, kind },
      async (identity, operationId) => {
        const fields = pickFields(await readJson(request), found.fields);
        const input = { ...fields, identity, operationId, taskId };
        return { ...(await found.run(input)), operationId };
      },
    );
    return json(result);
  },
);
