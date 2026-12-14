import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRuntimeConfig } from "@furtherwork/core/config";

/** Startup check: fails without leaking paths if required storage is unavailable. */
export async function checkStorageWritable(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const { fileRoot } = readRuntimeConfig(env);
  const probe = join(fileRoot, `.startup-${randomUUID()}`);
  try {
    await writeFile(probe, "", { flag: "wx" });
    await rm(probe, { force: true });
  } catch {
    throw new Error("Required file storage is unavailable");
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  checkStorageWritable()
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      console.error(
        error instanceof Error ? error.message : "Storage check failed",
      );
      process.exit(1);
    });
}
