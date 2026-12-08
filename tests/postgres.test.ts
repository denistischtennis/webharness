import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPostgres } from "../src/server/postgres.ts";

test("embedded postgres queries and transactions commit or roll back", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wh-postgres-"));
  const database = await openPostgres(
    { NODE_ENV: "test" },
    join(dir, "database"),
  );
  t.after(async () => {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });

  await database.query(
    "CREATE TABLE items (id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name TEXT NOT NULL)",
  );
  const inserted = await database.query<{ id: number }>(
    "INSERT INTO items (name) VALUES ($1) RETURNING id",
    ["kept"],
  );
  assert.deepEqual(inserted.rows, [{ id: 1 }]);
  assert.equal(inserted.affectedRows, 1);

  const value = await database.transaction(async (tx) => {
    await tx.query("INSERT INTO items (name) VALUES ($1)", ["committed"]);
    return "done";
  });
  assert.equal(value, "done");
  const committed = await database.query<{ name: string }>(
    "SELECT name FROM items WHERE id = 2",
  );
  assert.deepEqual(committed.rows, [{ name: "committed" }]);

  await assert.rejects(
    database.transaction(async (tx) => {
      await tx.query("INSERT INTO items (name) VALUES ($1)", ["rolled back"]);
      throw new Error("rollback");
    }),
    /rollback/,
  );
  const rolledBack = await database.query<{ count: number }>(
    "SELECT COUNT(*)::int AS count FROM items WHERE name = $1",
    ["rolled back"],
  );
  assert.deepEqual(rolledBack.rows, [{ count: 0 }]);
});

test("requires DATABASE_URL outside the test environment", async () => {
  await assert.rejects(
    openPostgres({}, "/tmp/unused-database"),
    /DATABASE_URL is required/,
  );
});
