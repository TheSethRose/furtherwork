import { healthSchema } from "@furtherwork/contracts";
import { createHealth } from "@furtherwork/core";
import { withRequestLog } from "../../../server/request-log";

export const dynamic = "force-dynamic";

export const GET = withRequestLog("health", () =>
  Response.json(healthSchema.parse(createHealth("web"))),
);
