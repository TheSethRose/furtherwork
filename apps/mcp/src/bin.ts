#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  checkProfileConnection,
  loadProfileConfig,
  redactSecrets,
  resolveProfile,
} from "./config";
import { serveStdio } from "./server";

const USAGE = `Usage: furtherwork-mcp [--profile <name>] [--config <path>] [--check]

  --profile  Server profile to use. Required when several exist and none is the default.
  --config   Profile file. Default: FURTHERWORK_PROFILES_PATH or ~/.config/furtherwork/profiles.json
  --check    Test the connection and credential, then exit 0 or 1.`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      profile: { type: "string" },
      config: { type: "string" },
      check: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const config = await loadProfileConfig({ path: values.config });
  const profile = await resolveProfile(config, { profile: values.profile });
  if (values.check) {
    const result = await checkProfileConnection(profile);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  const server = await serveStdio({ profile });
  const stop = () => {
    server.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

// Standard output carries the protocol, so problems go to standard error.
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Could not start";
  console.error(`furtherwork-mcp: ${redactSecrets(message)}`);
  process.exitCode = 1;
});
