import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import { ensureInstallationId } from "@furtherwork/db/runtime";
import postgres from "postgres";

/** Applies migrations and initializes the installation identity. Errors stay generic: no database details. */
export async function main(): Promise<void> {
  const migrations = await loadMigrations(process.env.MIGRATIONS_DIR);
  const sql = postgres(readDatabaseUrl(process.env), {
    max: 1,
    onnotice: () => {},
  });
  try {
    await migrate(sql, migrations);
    await ensureInstallationId(sql);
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
    .catch(() => {
      console.error("Migration failed");
      process.exit(1);
    });
}
