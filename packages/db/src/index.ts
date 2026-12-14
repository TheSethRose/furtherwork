import { z } from "zod";

export * from "./migrations";

const databaseUrlSchema = z.url({ protocol: /^postgres(ql)?$/ });

/** Reads DATABASE_URL. Errors never include the value, which may hold a password. */
export function readDatabaseUrl(
  env: Record<string, string | undefined>,
): string {
  const result = databaseUrlSchema.safeParse(env.DATABASE_URL);
  if (!result.success) {
    throw new Error("DATABASE_URL must be set to a postgres:// URL");
  }
  return result.data;
}
