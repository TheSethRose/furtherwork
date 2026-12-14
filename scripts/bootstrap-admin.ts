import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { bootstrapFirstAdmin } from "../packages/core/src/access/accounts";
import { AccessError } from "../packages/core/src/access/errors";

const USAGE =
  "Set DATABASE_URL, ADMIN_USERNAME, and ADMIN_DISPLAY_NAME (or pass --username and --display-name). Set ADMIN_PASSWORD or pipe the password on stdin.";

class UsageError extends Error {}

function readNames(args: string[], env: NodeJS.ProcessEnv) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        username: { type: "string" },
        "display-name": { type: "string" },
      },
    });
    return {
      username: values.username ?? env.ADMIN_USERNAME,
      displayName: values["display-name"] ?? env.ADMIN_DISPLAY_NAME,
    };
  } catch {
    // The parser's own message can repeat an argument.
    throw new UsageError(USAGE);
  }
}

async function readPassword(env: NodeJS.ProcessEnv): Promise<string> {
  if (env.ADMIN_PASSWORD) return env.ADMIN_PASSWORD;
  if (process.stdin.isTTY) return "";
  return (await text(process.stdin)).replace(/\r?\n$/, "");
}

/** Creates the first administrator once. Never prints the password or database URL. */
export async function main(): Promise<void> {
  const { username, displayName } = readNames(
    process.argv.slice(2),
    process.env,
  );
  if (!process.env.DATABASE_URL || !username || !displayName) {
    throw new UsageError(USAGE);
  }
  const password = await readPassword(process.env);
  if (!password) throw new UsageError(USAGE);
  const sql = postgres(readDatabaseUrl(process.env), {
    max: 1,
    onnotice: () => {},
  });
  try {
    const { account, backupCodes } = await bootstrapFirstAdmin(sql, {
      username,
      displayName,
      password,
    });
    console.log(`Administrator created: ${account.actorId}`);
    console.log("Backup recovery codes (shown once, each works once):");
    for (const code of backupCodes) console.log(code);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      const safe = error instanceof AccessError || error instanceof UsageError;
      console.error(safe ? error.message : "Bootstrap failed");
      process.exit(1);
    });
}
