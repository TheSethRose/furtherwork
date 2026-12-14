import { readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, expect, test } from "vitest";

const databaseUrl = readDatabaseUrl(process.env);
const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });

afterAll(() => sql.end());

test("connects to the database named in DATABASE_URL", async () => {
  const expected = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  const [row] = await sql`select current_database() as name`;
  expect(row?.name).toBe(expected);
});

test("commits writes, enforces constraints, and rolls back failures", async () => {
  await sql`create table smoke (id integer primary key, body text not null)`;
  try {
    await sql`insert into smoke values (1, 'saved')`;
    await expect(
      sql.begin(async (tx) => {
        await tx`insert into smoke values (2, 'discarded')`;
        await tx`insert into smoke values (1, 'duplicate')`;
      }),
    ).rejects.toMatchObject({ code: "23505" });
    expect([...(await sql`select id, body from smoke`)]).toEqual([
      { id: 1, body: "saved" },
    ]);
  } finally {
    await sql`drop table smoke`;
  }
});
