import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";

const pools = new Map<string, postgres.Sql>();

/** One pool per DATABASE_URL, opened on first use. */
export function getWebSql(): postgres.Sql {
  const url = readDatabaseUrl(process.env);
  let sql = pools.get(url);
  if (!sql) {
    sql = postgres(url, {
      max: 10,
      idle_timeout: 20,
      connect_timeout: 5,
      onnotice: () => {},
    });
    pools.set(url, sql);
  }
  return sql;
}

export async function closeWebSql(): Promise<void> {
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map((sql) => sql.end({ timeout: 5 })));
}
