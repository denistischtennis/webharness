import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Accounts, type Actor } from "../src/server/accounts.ts";

test("migrates legacy email identities to unique usernames", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('admin', 'owner')),
      salt TEXT NOT NULL, password_hash TEXT NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0, 1))
    ) STRICT;
    CREATE TABLE invitations (
      digest TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN ('admin', 'owner')),
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE audit (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor_email TEXT NOT NULL,
      action TEXT NOT NULL, target TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('success', 'denied', 'failed'))
    ) STRICT;
    INSERT INTO accounts VALUES
      ('one', 'alex@one.test', 'owner', 'salt', 'hash', 0),
      ('two', 'alex@two.test', 'owner', 'salt', 'hash', 0);
    INSERT INTO invitations VALUES
      ('invite', 'next.owner@example.test', 'owner', 4102444800000);
    INSERT INTO audit (at, actor_email, action, target, outcome) VALUES
      ('2026-01-01T00:00:00.000Z', 'alex@one.test', 'account.sign_in', 'one', 'success');
  `);

  const accounts = new Accounts(db);
  assert.deepEqual(
    [...db.prepare("SELECT id, username FROM accounts ORDER BY id").all()].map(
      (row) => ({ ...row }),
    ),
    [
      { id: "one", username: "alex" },
      { id: "two", username: "alex-2" },
    ],
  );
  assert.deepEqual(
    { ...db.prepare("SELECT username FROM invitations").get() },
    { username: "next.owner" },
  );
  assert.deepEqual(
    [...accounts.recentAudit()].map((row) => ({ ...row })),
    [
      {
        id: 1,
        at: "2026-01-01T00:00:00.000Z",
        actorUsername: "alex",
        action: "account.sign_in",
        target: "one",
        outcome: "success",
      },
    ],
  );
  for (const table of ["accounts", "invitations", "audit"])
    assert.equal(
      (
        db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      ).some(({ name }) => name.includes("email")),
      false,
    );
  const workspaceLimitColumns = db
    .prepare("PRAGMA table_info(accounts)")
    .all() as { name: string }[];
  assert.ok(
    workspaceLimitColumns.some(({ name }) => name === "workspace_limit"),
  );
  accounts.close();
});

test("migrates legacy per-workspace VPN configs into shared profiles", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('admin', 'owner')),
      salt TEXT NOT NULL, password_hash TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0, 1))
    ) STRICT;
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES accounts(id),
      name TEXT NOT NULL DEFAULT 'Workspace', harness TEXT NOT NULL DEFAULT 'omp',
      auto_stop INTEGER NOT NULL DEFAULT 1 CHECK(auto_stop IN (0, 1)),
      ports TEXT,
      vpn_enabled INTEGER NOT NULL DEFAULT 0, vpn_config TEXT, vpn_auth TEXT,
      dockerfile TEXT, build_context BLOB, build_context_name TEXT, active_build_id TEXT,
      provisioning_state TEXT NOT NULL DEFAULT 'ready',
      provisioning_phase TEXT NOT NULL DEFAULT 'ready', provisioning_error TEXT
    ) STRICT;
    INSERT INTO accounts VALUES ('a1', 'admin', 'admin', 'salt', 'hash', 0);
    INSERT INTO workspaces (id, owner_id, name, vpn_enabled, vpn_config, vpn_auth) VALUES
      ('w1', 'a1', 'alpha', 1, 'client' || char(10) || 'remote se-1.example.net 443 udp' || char(10), 'user1' || char(10) || 'secret'),
      ('w2', 'a1', 'beta', 1, 'client' || char(10) || 'remote se-1.example.net 443 udp' || char(10), 'user1' || char(10) || 'secret'),
      ('w3', 'a1', 'gamma', 0, 'client' || char(10) || 'remote ch-2.example.net 1194 udp' || char(10), 'user2' || char(10) || 'pw'),
      ('w4', 'a1', 'delta', 0, NULL, NULL);
  `);

  const accounts = new Accounts(db);
  const admin: Actor = {
    id: "a1",
    username: "admin",
    role: "admin",
    budgetUsd: null,
    spendUsd: 0,
    credentialsActive: false,
    session: "",
    expiresAt: 0,
  };
  const listed = accounts.vpns(admin);
  assert.equal(listed.length, 2);
  const se = listed.find(({ name }) => name === "se-1.example.net");
  const ch = listed.find(({ name }) => name === "ch-2.example.net");
  assert.ok(se !== undefined && ch !== undefined);
  assert.deepEqual(se.workspaces, [
    { id: "w1", name: "alpha", enabled: true },
    { id: "w2", name: "beta", enabled: true },
  ]);
  assert.deepEqual(ch.workspaces, [
    { id: "w3", name: "gamma", enabled: false },
  ]);
  assert.deepEqual(
    [
      ...db
        .prepare("SELECT id, vpn_id AS vpnId FROM workspaces ORDER BY id")
        .all(),
    ].map((row) => ({ ...row })),
    [
      { id: "w1", vpnId: se.id },
      { id: "w2", vpnId: se.id },
      { id: "w3", vpnId: ch.id },
      { id: "w4", vpnId: null },
    ],
  );
  assert.deepEqual(
    [
      ...db
        .prepare(
          "SELECT id, vpn_enabled AS enabled FROM workspaces ORDER BY id",
        )
        .all(),
    ].map((row) => ({ ...row })),
    [
      { id: "w1", enabled: 1 },
      { id: "w2", enabled: 1 },
      { id: "w3", enabled: 0 },
      { id: "w4", enabled: 0 },
    ],
  );
  assert.deepEqual(
    [
      ...db.prepare("SELECT id, isolation FROM workspaces ORDER BY id").all(),
    ].map((row) => ({ ...row })),
    [
      { id: "w1", isolation: "sandbox" },
      { id: "w2", isolation: "sandbox" },
      { id: "w3", isolation: "sandbox" },
      { id: "w4", isolation: "sandbox" },
    ],
  );
  accounts.close();
});
