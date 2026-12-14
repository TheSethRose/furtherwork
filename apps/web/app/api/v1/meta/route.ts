import type { Id } from "@furtherwork/contracts";
import { getWebSql } from "../../../../server/db";
import { json } from "../../../../server/session";
import { V1Error, v1Route } from "../../../../server/v1-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PROTOCOL_VERSION = "1";

export const GET = v1Route("v1.meta", async () => {
  const [installation] = await getWebSql()<{ id: Id }[]>`
    select id from installation`;
  if (!installation) {
    throw new V1Error("service_unavailable", "Server is not set up yet");
  }
  return json({
    installationId: installation.id,
    protocolVersion: PROTOCOL_VERSION,
    supportedProtocolVersions: [PROTOCOL_VERSION],
    capabilities: [
      "records",
      "revisions",
      "links",
      "attachments",
      "search",
      "tasks",
      "reservations",
      "checkpoints",
      "methods",
      "proposals",
      "reviews",
      "corrections",
      "changes",
    ],
    authModes: ["session_cookie", "bearer_agent"],
  });
});
