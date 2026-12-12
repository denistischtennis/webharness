import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stateDir } from "../shared/config.ts";
import {
  type CreateVpnInput,
  type HarnessId,
  type PublicAccount,
  type PublicVpn,
  type PublicWorkspace,
  type WorkspaceIsolation,
  workspaceIsolation,
  workspaceProvisioningPhase,
  workspaceProvisioningState,
  workspaceProvisioningValue,
} from "../shared/portal.ts";

const inviteLifetime = 24 * 60 * 60 * 1000;
export const sessionLifetime = 12 * 60 * 60 * 1000;
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const fakeSalt = randomBytes(16).toString("hex");
const vpnGateway = (config: string): string =>
  config.match(/^\s*remote\s+(\S+)/m)?.[1] ?? "";
const legacyUsername = (identity: string, used: Set<string>): string => {
  const stem =
    identity
      .split("@", 1)[0]
      ?.toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+|[^a-z0-9._-]+$/g, "")
      .slice(0, 64) || "user";
  let username = stem;
  for (let suffix = 2; used.has(username); suffix += 1)
    username = `${stem.slice(0, 64 - String(suffix).length - 1)}-${suffix}`;
  used.add(username);
  return username;
};

function derive(password: string, salt: string): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  scrypt(
    password,
    salt,
    32,
    { N: 32768, maxmem: 64 * 1024 * 1024 },
    (error, key) => {
      if (error) reject(error);
      else resolve(key);
    },
  );
  return promise;
}

export type Actor = PublicAccount & { session: string; expiresAt: number };
export type CreateWorkspaceResult =
  | { workspace: PublicWorkspace }
  | { limit: number };
type Outcome = "success" | "denied" | "failed";
type AccountRow = PublicAccount & {
  salt: string;
  passwordHash: string;
  disabled: number;
};

export async function openAccounts() {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const stat = await lstat(stateDir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error(
      "WH_STATE_DIR must be an operator-owned directory with mode 0700.",
    );
  }
  const file = join(stateDir, "accounts.sqlite");
  const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && (!existing.isFile() || existing.uid !== stat.uid)) {
    throw new Error("The account database must be an operator-owned file.");
  }
  return new Accounts(new DatabaseSync(file));
}

export class Accounts {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    const accountColumns = db.prepare("PRAGMA table_info(accounts)").all() as {
      name: string;
    }[];
    if (
      accountColumns.some(({ name }) => name === "email") &&
      !accountColumns.some(({ name }) => name === "username")
    ) {
      const accounts = db
        .prepare("SELECT id, email FROM accounts ORDER BY id")
        .all() as { id: string; email: string }[];
      const used = new Set<string>();
      const migrated = new Map<string, string>();
      db.exec("ALTER TABLE accounts RENAME COLUMN email TO username");
      const updateAccount = db.prepare(
        "UPDATE accounts SET username = ? WHERE id = ?",
      );
      for (const account of accounts) {
        const username = legacyUsername(account.email, used);
        migrated.set(account.email, username);
        updateAccount.run(username, account.id);
      }
      const invitationColumns = db
        .prepare("PRAGMA table_info(invitations)")
        .all() as { name: string }[];
      if (invitationColumns.some(({ name }) => name === "email")) {
        const invitations = db
          .prepare("SELECT digest, email FROM invitations ORDER BY digest")
          .all() as { digest: string; email: string }[];
        db.exec("ALTER TABLE invitations RENAME COLUMN email TO username");
        const updateInvitation = db.prepare(
          "UPDATE invitations SET username = ? WHERE digest = ?",
        );
        for (const invitation of invitations)
          updateInvitation.run(
            migrated.get(invitation.email) ??
              legacyUsername(invitation.email, used),
            invitation.digest,
          );
      }
      const auditColumns = db.prepare("PRAGMA table_info(audit)").all() as {
        name: string;
      }[];
      if (auditColumns.some(({ name }) => name === "actor_email")) {
        const entries = db
          .prepare(
            "SELECT id, actor_email AS actorEmail FROM audit ORDER BY id",
          )
          .all() as { id: number; actorEmail: string }[];
        db.exec(
          "ALTER TABLE audit RENAME COLUMN actor_email TO actor_username",
        );
        const updateAudit = db.prepare(
          "UPDATE audit SET actor_username = ? WHERE id = ?",
        );
        for (const entry of entries)
          updateAudit.run(
            migrated.get(entry.actorEmail) ??
              legacyUsername(entry.actorEmail, new Set()),
            entry.id,
          );
      }
    }
    const shape = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspaces'",
      )
      .get() as { sql: string } | undefined;
    if (shape && !shape.sql.includes("harness")) {
      // One workspace per owner was enforced by a UNIQUE column; owners may
      // now hold several named workspaces across different harnesses.
      db.exec(`
        CREATE TABLE workspaces_new (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES accounts(id),
          name TEXT NOT NULL DEFAULT 'Workspace', harness TEXT NOT NULL DEFAULT 'omp'
        ) STRICT;
        INSERT INTO workspaces_new (id, owner_id, name, harness)
          SELECT id, owner_id, 'Workspace', 'omp' FROM workspaces;
        DROP TABLE workspaces;
        ALTER TABLE workspaces_new RENAME TO workspaces;
      `);
    } else if (shape && !shape.sql.includes("name TEXT")) {
      db.exec(
        "ALTER TABLE workspaces ADD COLUMN name TEXT NOT NULL DEFAULT 'Workspace'",
      );
    }
    if (shape && !shape.sql.includes("auto_stop"))
      db.exec(
        "ALTER TABLE workspaces ADD COLUMN auto_stop INTEGER NOT NULL DEFAULT 1 CHECK(auto_stop IN (0, 1))",
      );
    const workspaceColumns = db
      .prepare("PRAGMA table_info(workspaces)")
      .all() as {
      name: string;
    }[];
    for (const column of [
      "dockerfile",
      "build_context",
      "build_context_name",
      "active_build_id",
    ])
      if (workspaceColumns.some(({ name }) => name === column))
        db.exec(`ALTER TABLE workspaces DROP COLUMN ${column}`);
    if (shape && !workspaceColumns.some(({ name }) => name === "ports"))
      db.exec("ALTER TABLE workspaces ADD COLUMN ports TEXT");
    if (shape && !workspaceColumns.some(({ name }) => name === "vpn_enabled"))
      db.exec(
        "ALTER TABLE workspaces ADD COLUMN vpn_enabled INTEGER NOT NULL DEFAULT 0",
      );
    if (shape && !workspaceColumns.some(({ name }) => name === "vpn_config"))
      db.exec("ALTER TABLE workspaces ADD COLUMN vpn_config TEXT");
    if (shape && !workspaceColumns.some(({ name }) => name === "vpn_auth"))
      db.exec("ALTER TABLE workspaces ADD COLUMN vpn_auth TEXT");
    if (shape && !workspaceColumns.some(({ name }) => name === "vpn_id"))
      db.exec("ALTER TABLE workspaces ADD COLUMN vpn_id TEXT");
    if (
      shape &&
      !workspaceColumns.some(({ name }) => name === "provisioning_state")
    )
      db.exec(
        "ALTER TABLE workspaces ADD COLUMN provisioning_state TEXT NOT NULL DEFAULT 'ready'",
      );
    if (
      shape &&
      !workspaceColumns.some(({ name }) => name === "provisioning_phase")
    )
      db.exec(
        "ALTER TABLE workspaces ADD COLUMN provisioning_phase TEXT NOT NULL DEFAULT 'ready'",
      );
    if (
      shape &&
      !workspaceColumns.some(({ name }) => name === "provisioning_error")
    )
      db.exec("ALTER TABLE workspaces ADD COLUMN provisioning_error TEXT");
    if (shape && !workspaceColumns.some(({ name }) => name === "isolation"))
      db.exec(
        "ALTER TABLE workspaces ADD COLUMN isolation TEXT NOT NULL DEFAULT 'sandbox'",
      );
    const sessionShape = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_sessions'",
      )
      .get() as { sql: string } | undefined;
    if (sessionShape && !sessionShape.sql.includes("archived_at"))
      db.exec("ALTER TABLE workspace_sessions ADD COLUMN archived_at INTEGER");
    if (sessionShape && !sessionShape.sql.includes("folder"))
      db.exec("ALTER TABLE workspace_sessions ADD COLUMN folder TEXT");
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('admin', 'owner')),
        salt TEXT NOT NULL, password_hash TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0, 1)),
        workspace_limit INTEGER CHECK(workspace_limit IS NULL OR workspace_limit >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES accounts(id),
        name TEXT NOT NULL DEFAULT 'Workspace', harness TEXT NOT NULL DEFAULT 'omp',
        isolation TEXT NOT NULL DEFAULT 'sandbox' CHECK(isolation IN ('sandbox', 'container')),
        auto_stop INTEGER NOT NULL DEFAULT 1 CHECK(auto_stop IN (0, 1)),
        ports TEXT,
        vpn_enabled INTEGER NOT NULL DEFAULT 1, vpn_config TEXT, vpn_auth TEXT,
        vpn_id TEXT,
        provisioning_state TEXT NOT NULL DEFAULT 'ready',
        provisioning_phase TEXT NOT NULL DEFAULT 'ready', provisioning_error TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS workspace_sessions (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL, created_at INTEGER NOT NULL, archived_at INTEGER, folder TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS account_harness_settings (
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        harness TEXT NOT NULL, settings TEXT NOT NULL,
        PRIMARY KEY (account_id, harness)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS vpns (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        name TEXT NOT NULL, config TEXT NOT NULL, auth TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS workspace_sessions_by_workspace ON workspace_sessions(workspace_id, archived_at, created_at, id);
      INSERT INTO workspace_sessions (id, workspace_id, name, created_at, archived_at)
        SELECT id, id, 'Session 1', 0, NULL FROM workspaces
        WHERE NOT EXISTS (SELECT 1 FROM workspace_sessions WHERE workspace_sessions.workspace_id = workspaces.id);
      CREATE TABLE IF NOT EXISTS invitations (
        digest TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('admin', 'owner')),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        digest TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sessions_by_account ON sessions(account_id);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor_username TEXT NOT NULL, action TEXT NOT NULL,
        target TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('success', 'denied', 'failed'))
      ) STRICT;
    `);
    const workspaceLimitColumns = db
      .prepare("PRAGMA table_info(accounts)")
      .all() as { name: string }[];
    if (!workspaceLimitColumns.some(({ name }) => name === "workspace_limit"))
      db.exec("ALTER TABLE accounts ADD COLUMN workspace_limit INTEGER");
    db.exec("DROP TABLE IF EXISTS workspace_image_builds");
    this.#migrateLegacyVpn(db);
  }

  #migrateLegacyVpn(db: DatabaseSync): void {
    const legacy = db
      .prepare(`
        SELECT owner_id AS ownerId, name, vpn_config AS config, COALESCE(vpn_auth, '') AS auth
        FROM workspaces
        WHERE vpn_id IS NULL AND vpn_config IS NOT NULL AND vpn_config <> ''
        ORDER BY owner_id, name
      `)
      .all() as {
      ownerId: string;
      name: string;
      config: string;
      auth: string;
    }[];
    if (!legacy.length) return;
    const ids = new Map<string, string>();
    const insert = db.prepare(
      "INSERT INTO vpns (id, account_id, name, config, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const link = db.prepare(
      "UPDATE workspaces SET vpn_id = ? WHERE owner_id = ? AND vpn_config = ? AND COALESCE(vpn_auth, '') = ?",
    );
    for (const row of legacy) {
      const key = `${row.ownerId}\u0000${row.config}\u0000${row.auth}`;
      let id = ids.get(key);
      if (id === undefined) {
        id = randomUUID();
        const host = vpnGateway(row.config);
        insert.run(
          id,
          row.ownerId,
          host === "" ? `${row.name} VPN` : host,
          row.config,
          row.auth,
          Date.now(),
        );
        ids.set(key, id);
      }
      link.run(id, row.ownerId, row.config, row.auth);
    }
  }

  close() {
    this.#db.close();
  }

  #transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #account(username: string): AccountRow | undefined {
    return this.#db
      .prepare(
        "SELECT id, username, role, salt, password_hash AS passwordHash, disabled FROM accounts WHERE username = ?",
      )
      .get(username) as AccountRow | undefined;
  }
  #session(accountId: string) {
    const bare = token();
    const now = Date.now();
    this.#db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    this.#db
      .prepare("INSERT INTO sessions VALUES (?, ?, ?)")
      .run(digest(bare), accountId, now + sessionLifetime);
    return bare;
  }

  actor(bare: string | undefined): Actor | undefined {
    if (!bare || !/^[\w-]{43}$/.test(bare)) return;
    return this.#db
      .prepare(`
      SELECT accounts.id, username, role, sessions.digest AS session, sessions.expires_at AS expiresAt
      FROM sessions JOIN accounts ON accounts.id = sessions.account_id
      WHERE sessions.digest = ? AND sessions.expires_at > ? AND disabled = 0
    `)
      .get(digest(bare), Date.now()) as Actor | undefined;
  }

  async signIn(username: string, password: string) {
    const account = this.#account(username);
    const candidate = await derive(password, account?.salt ?? fakeSalt);
    const expected = account
      ? Buffer.from(account.passwordHash, "hex")
      : Buffer.alloc(32);
    if (!timingSafeEqual(candidate, expected) || !account) return;
    return this.#transaction(() => {
      if (this.#account(username)?.disabled !== 0) return;
      this.audit(username, "account.sign_in", account.id, "success");
      return this.#session(account.id);
    });
  }

  signOut(actor: Actor) {
    this.#transaction(() => {
      this.#db
        .prepare("DELETE FROM sessions WHERE digest = ?")
        .run(actor.session);
      this.audit(actor.username, "account.sign_out", actor.id, "success");
    });
  }

  invite(actorUsername: string, username: string, role: PublicAccount["role"]) {
    return this.#transaction(() => {
      if (
        this.#account(username) ||
        (role === "admin" &&
          this.#db.prepare("SELECT 1 FROM accounts WHERE role = 'admin'").get())
      )
        return;
      const code = token();
      const expiresAt = Date.now() + inviteLifetime;
      if (role === "admin")
        this.#db.exec("DELETE FROM invitations WHERE role = 'admin'");
      this.#db
        .prepare(`
        INSERT INTO invitations VALUES (?, ?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET digest = excluded.digest, role = excluded.role, expires_at = excluded.expires_at
      `)
        .run(digest(code), username, role, expiresAt);
      this.audit(actorUsername, "account.invite", username, "success");
      return { code, expiresAt: new Date(expiresAt).toISOString() };
    });
  }

  async redeem(code: string, password: string) {
    const hashedCode = digest(code);
    const lookup = this.#db.prepare(
      "SELECT username, role FROM invitations WHERE digest = ? AND expires_at > ?",
    );
    if (!lookup.get(hashedCode, Date.now())) return;
    const salt = randomBytes(16).toString("hex");
    const key = await derive(password, salt);
    return this.#transaction(() => {
      const invitation = lookup.get(hashedCode, Date.now()) as
        | Pick<PublicAccount, "username" | "role">
        | undefined;
      if (!invitation) return;
      const id = randomUUID();
      const { username, role } = invitation;
      this.#db
        .prepare("DELETE FROM invitations WHERE digest = ?")
        .run(hashedCode);
      this.#db
        .prepare(
          "INSERT INTO accounts (id, username, role, salt, password_hash) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, username, role, salt, key.toString("hex"));
      if (role === "owner") {
        const workspace = randomUUID();
        this.#db
          .prepare(
            "INSERT INTO workspaces (id, owner_id, name, harness) VALUES (?, ?, 'Workspace', 'omp')",
          )
          .run(workspace, id);
        this.#db
          .prepare(
            "INSERT INTO workspace_sessions (id, workspace_id, name, created_at) VALUES (?, ?, 'Session 1', ?)",
          )
          .run(workspace, workspace, Date.now());
      }
      this.audit(username, "account.redeem", id, "success");
      return this.#session(id);
    });
  }

  listAccounts() {
    return (
      this.#db
        .prepare(`
        SELECT accounts.id, accounts.username, accounts.role, accounts.disabled,
               accounts.workspace_limit AS workspaceLimit,
               (SELECT COUNT(*) FROM workspaces WHERE owner_id = accounts.id) AS workspaceCount
        FROM accounts ORDER BY username
      `)
        .all() as {
        id: string;
        username: string;
        role: PublicAccount["role"];
        disabled: number;
        workspaceLimit: number | null;
        workspaceCount: number;
      }[]
    ).map((row) => ({
      ...row,
      disabled: row.disabled === 1,
      workspaceLimit: row.workspaceLimit,
      workspaceCount: row.workspaceCount,
    }));
  }

  setWorkspaceLimit(
    actor: Actor,
    id: string,
    limit: number | null,
  ): "ok" | "not-found" {
    return this.#transaction(() => {
      const target = this.#db
        .prepare("SELECT role FROM accounts WHERE id = ?")
        .get(id) as { role: string } | undefined;
      if (target?.role !== "owner") return "not-found";
      this.#db
        .prepare("UPDATE accounts SET workspace_limit = ? WHERE id = ?")
        .run(limit, id);
      this.audit(
        actor.username,
        "account.workspace_limit.configure",
        id,
        "success",
      );
      return "ok";
    });
  }

  disable(actor: Actor, id: string): "ok" | "not-found" | "last-owner" {
    return this.#transaction(() => {
      const target = this.#db
        .prepare("SELECT role, disabled FROM accounts WHERE id = ?")
        .get(id) as { role: string; disabled: number } | undefined;
      if (target?.role !== "owner" || target.disabled) return "not-found";
      const active = this.#db
        .prepare(
          "SELECT COUNT(*) AS count FROM accounts WHERE role = 'owner' AND disabled = 0",
        )
        .get() as { count: number };
      if (active.count <= 1) return "last-owner";
      this.#db.prepare("UPDATE accounts SET disabled = 1 WHERE id = ?").run(id);
      this.#db.prepare("DELETE FROM sessions WHERE account_id = ?").run(id);
      this.audit(actor.username, "account.disable", id, "success");
      return "ok";
    });
  }

  enable(actor: Actor, id: string): "ok" | "not-found" {
    return this.#transaction(() => {
      const target = this.#db
        .prepare("SELECT role, disabled FROM accounts WHERE id = ?")
        .get(id) as { role: string; disabled: number } | undefined;
      if (target?.role !== "owner") return "not-found";
      if (target.disabled) {
        this.#db
          .prepare("UPDATE accounts SET disabled = 0 WHERE id = ?")
          .run(id);
        this.audit(actor.username, "account.enable", id, "success");
      }
      return "ok";
    });
  }

  workspaces(actor: Actor): PublicWorkspace[] {
    const workspaces = this.#db
      .prepare(`
      SELECT workspaces.id, workspaces.name, accounts.username AS ownerUsername, workspaces.harness,
             workspaces.isolation,
             workspaces.auto_stop AS autoStop, workspaces.ports AS portsJson,
             workspaces.vpn_enabled AS vpnEnabled, workspaces.vpn_id AS vpnId,
             vpns.name AS vpnName,
             workspaces.provisioning_state AS provisioningState,
             workspaces.provisioning_phase AS provisioningPhase,
             workspaces.provisioning_error AS provisioningError
      FROM workspaces JOIN accounts ON accounts.id = workspaces.owner_id
      LEFT JOIN vpns ON vpns.id = workspaces.vpn_id
      WHERE ? = 'admin' OR owner_id = ? ORDER BY ownerUsername, workspaces.name, workspaces.id
    `)
      .all(actor.role, actor.id) as (Omit<
      PublicWorkspace,
      | "sessions"
      | "autoStop"
      | "provisioning"
      | "ports"
      | "vpnEnabled"
      | "vpnId"
      | "vpnName"
    > & {
      autoStop: number;
      portsJson: string | null;
      vpnEnabled: number;
      vpnId: string | null;
      vpnName: string | null;
      provisioningState: PublicWorkspace["provisioning"]["state"];
      provisioningPhase: PublicWorkspace["provisioning"]["phase"];
      provisioningError: string | null;
    })[];
    const sessionQuery = this.#db.prepare(
      "SELECT id, name, CASE WHEN archived_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', archived_at / 1000.0, 'unixepoch') END AS archivedAt, COALESCE(folder, '') AS folder FROM workspace_sessions WHERE workspace_id = ? ORDER BY archived_at IS NOT NULL, created_at, id",
    );
    return workspaces.map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      ownerUsername: workspace.ownerUsername,
      harness: workspace.harness,
      isolation: workspaceIsolation.parse(workspace.isolation),
      autoStop: workspace.autoStop === 1,
      ports: this.#parsePorts(workspace.portsJson),
      vpnEnabled: workspace.vpnEnabled === 1,
      vpnId: workspace.vpnId,
      vpnName: workspace.vpnName ?? "",
      provisioning: workspaceProvisioningValue(
        workspaceProvisioningState.parse(workspace.provisioningState),
        workspaceProvisioningPhase.parse(workspace.provisioningPhase),
        workspace.provisioningError,
      ),
      sessions: sessionQuery.all(workspace.id) as PublicWorkspace["sessions"],
    }));
  }

  ownedWorkspaceIds(actor: Actor, harness: HarnessId): string[] {
    return (
      this.#db
        .prepare(
          "SELECT id FROM workspaces WHERE owner_id = ? AND harness = ? ORDER BY id",
        )
        .all(actor.id, harness) as { id: string }[]
    ).map(({ id }) => id);
  }
  accountWorkspaces(accountId: string): {
    id: string;
    harness: HarnessId;
    isolation: WorkspaceIsolation;
    autoStop: boolean;
    ports: string[];
    vpnEnabled: boolean;
    vpnConfig: string;
    vpnAuth: string;
  }[] {
    return (
      this.#db
        .prepare(`
          SELECT workspaces.id, workspaces.harness, workspaces.isolation,
                 workspaces.auto_stop AS autoStop,
                 workspaces.ports AS portsJson,
                 workspaces.vpn_enabled AS vpnEnabled, vpns.config AS vpnConfig,
                 vpns.auth AS vpnAuth
          FROM workspaces
          LEFT JOIN vpns ON vpns.id = workspaces.vpn_id
          WHERE workspaces.owner_id = ? ORDER BY workspaces.id
        `)
        .all(accountId) as {
        id: string;
        harness: HarnessId;
        isolation: string;
        autoStop: number;
        portsJson: string | null;
        vpnEnabled: number;
        vpnConfig: string | null;
        vpnAuth: string | null;
      }[]
    ).map((workspace) => ({
      id: workspace.id,
      harness: workspace.harness,
      isolation: workspaceIsolation.parse(workspace.isolation),
      autoStop: workspace.autoStop === 1,
      ports: this.#parsePorts(workspace.portsJson),
      vpnEnabled: workspace.vpnEnabled === 1,
      vpnConfig: workspace.vpnConfig ?? "",
      vpnAuth: workspace.vpnAuth ?? "",
    }));
  }

  runtimeWorkspaces(): {
    id: string;
    harness: HarnessId;
    isolation: WorkspaceIsolation;
    autoStop: boolean;
    accountId: string;
    ports: string[];
    vpnEnabled: boolean;
    vpnConfig: string;
    vpnAuth: string;
  }[] {
    return (
      this.#db
        .prepare(`
          SELECT workspaces.id, workspaces.harness, workspaces.isolation,
                 workspaces.auto_stop AS autoStop,
                 workspaces.owner_id AS accountId,
                 workspaces.ports AS portsJson,
                 workspaces.vpn_enabled AS vpnEnabled, vpns.config AS vpnConfig,
                 vpns.auth AS vpnAuth
          FROM workspaces
          LEFT JOIN vpns ON vpns.id = workspaces.vpn_id
          WHERE workspaces.provisioning_state = 'ready'
          ORDER BY workspaces.id
        `)
        .all() as {
        id: string;
        harness: HarnessId;
        isolation: string;
        autoStop: number;
        accountId: string;
        portsJson: string | null;
        vpnEnabled: number;
        vpnConfig: string | null;
        vpnAuth: string | null;
      }[]
    ).map((workspace) => ({
      id: workspace.id,
      harness: workspace.harness,
      isolation: workspaceIsolation.parse(workspace.isolation),
      autoStop: workspace.autoStop === 1,
      accountId: workspace.accountId,
      ports: this.#parsePorts(workspace.portsJson),
      vpnEnabled: workspace.vpnEnabled === 1,
      vpnConfig: workspace.vpnConfig ?? "",
      vpnAuth: workspace.vpnAuth ?? "",
    }));
  }

  workspaceOwnerId(id: string): string | undefined {
    return (
      this.#db
        .prepare("SELECT owner_id AS ownerId FROM workspaces WHERE id = ?")
        .get(id) as { ownerId: string } | undefined
    )?.ownerId;
  }

  runtimeWorkspace(actor: Actor, id: string) {
    const row = this.#db
      .prepare(`
        SELECT workspaces.id, workspaces.harness, workspaces.isolation,
               workspaces.auto_stop AS autoStop,
               workspaces.owner_id AS accountId,
               workspaces.ports AS portsJson,
               workspaces.vpn_enabled AS vpnEnabled, vpns.config AS vpnConfig,
               vpns.auth AS vpnAuth
        FROM workspaces
        LEFT JOIN vpns ON vpns.id = workspaces.vpn_id
        WHERE workspaces.id = ? AND (? = 'admin' OR workspaces.owner_id = ?)
      `)
      .get(id, actor.role, actor.id) as
      | {
          id: string;
          harness: HarnessId;
          isolation: string;
          autoStop: number;
          accountId: string;
          portsJson: string | null;
          vpnEnabled: number;
          vpnConfig: string | null;
          vpnAuth: string | null;
        }
      | undefined;
    if (row === undefined) return undefined;
    const {
      portsJson,
      autoStop,
      vpnEnabled,
      vpnConfig,
      vpnAuth,
      isolation,
      ...workspace
    } = row;
    return {
      ...workspace,
      isolation: workspaceIsolation.parse(isolation),
      autoStop: autoStop === 1,
      ports: this.#parsePorts(portsJson),
      vpnEnabled: vpnEnabled === 1,
      vpnConfig: vpnConfig ?? "",
      vpnAuth: vpnAuth ?? "",
    };
  }

  harnessSettings(actor: Actor, harness: HarnessId): string | undefined {
    return (
      this.#db
        .prepare(
          "SELECT settings FROM account_harness_settings WHERE account_id = ? AND harness = ?",
        )
        .get(actor.id, harness) as { settings: string } | undefined
    )?.settings;
  }

  saveHarnessSettings(
    actor: Actor,
    harness: HarnessId,
    settings: string,
  ): void {
    this.#db
      .prepare(`
        INSERT INTO account_harness_settings (account_id, harness, settings)
        VALUES (?, ?, ?)
        ON CONFLICT(account_id, harness) DO UPDATE SET settings = excluded.settings
      `)
      .run(actor.id, harness, settings);
  }

  createWorkspace(
    actor: Actor,
    name: string,
    harness: HarnessId,
    isolation: WorkspaceIsolation = "sandbox",
  ): CreateWorkspaceResult {
    return this.#transaction(() => {
      const owner = this.#db
        .prepare(
          "SELECT role, workspace_limit AS workspaceLimit FROM accounts WHERE id = ?",
        )
        .get(actor.id) as
        | { role: PublicAccount["role"]; workspaceLimit: number | null }
        | undefined;
      if (owner?.role === "owner" && owner.workspaceLimit !== null) {
        const count = this.#db
          .prepare(
            "SELECT COUNT(*) AS count FROM workspaces WHERE owner_id = ?",
          )
          .get(actor.id) as { count: number };
        if (count.count >= owner.workspaceLimit)
          return { limit: owner.workspaceLimit };
      }
      const id = randomUUID();
      this.#db
        .prepare(
          "INSERT INTO workspaces (id, owner_id, name, harness, isolation, vpn_enabled, provisioning_state, provisioning_phase) VALUES (?, ?, ?, ?, ?, 1, 'provisioning', 'database')",
        )
        .run(id, actor.id, name, harness, isolation);
      const workspaceSession = {
        id,
        name: "Session 1",
        archivedAt: null,
        folder: "",
      };
      this.#db
        .prepare(
          "INSERT INTO workspace_sessions (id, workspace_id, name, created_at, archived_at, folder) VALUES (?, ?, ?, ?, NULL, ?)",
        )
        .run(workspaceSession.id, id, workspaceSession.name, Date.now(), "");
      this.audit(actor.username, "workspace.create", id, "success");
      return {
        workspace: {
          id,
          name,
          ownerUsername: actor.username,
          harness,
          isolation,
          autoStop: true,
          ports: [],
          vpnEnabled: true,
          vpnId: null,
          vpnName: "",
          provisioning: workspaceProvisioningValue("provisioning", "database"),
          sessions: [workspaceSession],
        },
      };
    });
  }

  setWorkspaceProvisioning(
    id: string,
    state: PublicWorkspace["provisioning"]["state"],
    phase: PublicWorkspace["provisioning"]["phase"],
    error: string | null = null,
  ): boolean {
    return (
      this.#db
        .prepare(`
          UPDATE workspaces
          SET provisioning_state = ?, provisioning_phase = ?, provisioning_error = ?
          WHERE id = ?
        `)
        .run(state, phase, error === null ? null : error.slice(0, 500), id)
        .changes > 0
    );
  }

  canAccess(actor: Actor, id: string) {
    return Boolean(
      this.#db
        .prepare(
          "SELECT 1 FROM workspaces WHERE id = ? AND (? = 'admin' OR owner_id = ?)",
        )
        .get(id, actor.role, actor.id),
    );
  }
  workspaceHarness(actor: Actor, id: string): HarnessId | undefined {
    return (
      this.#db
        .prepare(
          "SELECT harness FROM workspaces WHERE id = ? AND (? = 'admin' OR owner_id = ?)",
        )
        .get(id, actor.role, actor.id) as { harness: HarnessId } | undefined
    )?.harness;
  }
  #parsePorts(value: string | null): string[] {
    if (value === null || value === "") return [];
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed)
        ? parsed.filter((entry): entry is string => typeof entry === "string")
        : [];
    } catch {
      return [];
    }
  }
  setWorkspaceAutoStop(actor: Actor, id: string, enabled: boolean): boolean {
    const result = this.#db
      .prepare(
        "UPDATE workspaces SET auto_stop = ? WHERE id = ? AND (? = 'admin' OR owner_id = ?)",
      )
      .run(enabled ? 1 : 0, id, actor.role, actor.id);
    if (result.changes)
      this.audit(
        actor.username,
        "workspace.auto-stop.configure",
        id,
        "success",
      );
    return result.changes > 0;
  }
  setWorkspacePorts(
    actor: Actor,
    id: string,
    ports: readonly string[],
  ): boolean {
    const result = this.#db
      .prepare(
        "UPDATE workspaces SET ports = ? WHERE id = ? AND (? = 'admin' OR owner_id = ?)",
      )
      .run(JSON.stringify([...ports]), id, actor.role, actor.id);
    if (result.changes)
      this.audit(actor.username, "workspace.ports.configure", id, "success");
    return result.changes > 0;
  }
  setWorkspaceVpn(
    actor: Actor,
    id: string,
    input: { vpnId: string | null; enabled: boolean },
  ): boolean {
    return this.#transaction(() => {
      const current = this.#db
        .prepare(
          "SELECT vpn_id AS vpnId FROM workspaces WHERE id = ? AND (? = 'admin' OR owner_id = ?)",
        )
        .get(id, actor.role, actor.id) as { vpnId: string | null } | undefined;
      if (current === undefined) return false;
      if (
        input.vpnId !== null &&
        input.vpnId !== current.vpnId &&
        this.#db
          .prepare(
            "SELECT id FROM vpns WHERE id = ? AND (? = 'admin' OR account_id = ?)",
          )
          .get(input.vpnId, actor.role, actor.id) === undefined
      )
        return false;
      this.#db
        .prepare(
          "UPDATE workspaces SET vpn_enabled = ?, vpn_id = ? WHERE id = ?",
        )
        .run(input.enabled ? 1 : 0, input.vpnId, id);
      this.audit(actor.username, "workspace.vpn.configure", id, "success");
      return true;
    });
  }
  vpns(actor: Actor): PublicVpn[] {
    const rows = this.#db
      .prepare(`
        SELECT id, account_id, name, config, auth
        FROM vpns
        WHERE ? = 'admin' OR account_id = ?
           OR id IN (SELECT vpn_id FROM workspaces WHERE owner_id = ? AND vpn_id IS NOT NULL)
        ORDER BY name COLLATE NOCASE, id
      `)
      .all(actor.role, actor.id, actor.id) as {
      id: string;
      account_id: string;
      name: string;
      config: string;
      auth: string;
    }[];
    const attached = this.#db
      .prepare(`
        SELECT workspaces.vpn_id AS vpnId, workspaces.id, workspaces.name,
               workspaces.vpn_enabled AS enabled
        FROM workspaces JOIN accounts ON accounts.id = workspaces.owner_id
        WHERE (? = 'admin' OR workspaces.owner_id = ?) AND workspaces.vpn_id IS NOT NULL
        ORDER BY workspaces.name, workspaces.id
      `)
      .all(actor.role, actor.id) as {
      vpnId: string;
      id: string;
      name: string;
      enabled: number;
    }[];
    return rows.map((vpn) => {
      // A member may use an administrator-owned profile attached to their
      // workspace, but must never receive its private key or credentials.
      const visible = actor.role === "admin" || vpn.account_id === actor.id;
      return {
        id: vpn.id,
        name: vpn.name,
        gateway: vpnGateway(vpn.config),
        username: visible ? (vpn.auth.split("\n", 1)[0]?.trim() ?? "") : "",
        config: visible ? vpn.config : "",
        auth: visible ? vpn.auth : "",
        workspaces: attached
          .filter((row) => row.vpnId === vpn.id)
          .map((row) => ({
            id: row.id,
            name: row.name,
            enabled: row.enabled === 1,
          })),
      };
    });
  }
  createVpn(actor: Actor, input: CreateVpnInput): PublicVpn {
    const id = randomUUID();
    this.#db
      .prepare(
        "INSERT INTO vpns (id, account_id, name, config, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, actor.id, input.name, input.config, input.auth, Date.now());
    this.audit(actor.username, "vpn.create", id, "success");
    return {
      id,
      name: input.name,
      gateway: vpnGateway(input.config),
      username: input.auth.split("\n", 1)[0]?.trim() ?? "",
      config: input.config,
      auth: input.auth,
      workspaces: [],
    };
  }
  updateVpn(actor: Actor, id: string, input: CreateVpnInput): boolean {
    const result = this.#db
      .prepare(
        "UPDATE vpns SET name = ?, config = ?, auth = ? WHERE id = ? AND (? = 'admin' OR account_id = ?)",
      )
      .run(input.name, input.config, input.auth, id, actor.role, actor.id);
    if (result.changes) this.audit(actor.username, "vpn.update", id, "success");
    return result.changes > 0;
  }
  vpnWorkspaceIds(vpnId: string): string[] {
    return (
      this.#db
        .prepare("SELECT id FROM workspaces WHERE vpn_id = ? ORDER BY id")
        .all(vpnId) as { id: string }[]
    ).map((row) => row.id);
  }
  deleteVpn(actor: Actor, id: string): "deleted" | "attached" | "missing" {
    return this.#transaction(() => {
      const owned = this.#db
        .prepare(
          "SELECT id FROM vpns WHERE id = ? AND (? = 'admin' OR account_id = ?)",
        )
        .get(id, actor.role, actor.id);
      if (owned === undefined) return "missing";
      const attached = this.#db
        .prepare("SELECT COUNT(*) AS count FROM workspaces WHERE vpn_id = ?")
        .get(id) as { count: number };
      if (attached.count > 0) return "attached";
      this.#db.prepare("DELETE FROM vpns WHERE id = ?").run(id);
      this.audit(actor.username, "vpn.delete", id, "success");
      return "deleted";
    });
  }
  attachVpnWorkspace(
    actor: Actor,
    vpnId: string,
    workspaceId: string,
  ): boolean {
    return this.#transaction(() => {
      const owned = this.#db
        .prepare(
          "SELECT id FROM vpns WHERE id = ? AND (? = 'admin' OR account_id = ?)",
        )
        .get(vpnId, actor.role, actor.id);
      const workspace = this.#db
        .prepare(
          "SELECT id FROM workspaces WHERE id = ? AND (? = 'admin' OR owner_id = ?)",
        )
        .get(workspaceId, actor.role, actor.id);
      if (owned === undefined || workspace === undefined) return false;
      this.#db
        .prepare(
          "UPDATE workspaces SET vpn_id = ?, vpn_enabled = 1 WHERE id = ?",
        )
        .run(vpnId, workspaceId);
      this.audit(actor.username, "vpn.attach", workspaceId, "success");
      return true;
    });
  }
  detachVpnWorkspace(
    actor: Actor,
    vpnId: string,
    workspaceId: string,
  ): boolean {
    const result = this.#db
      .prepare(
        "UPDATE workspaces SET vpn_id = NULL WHERE id = ? AND vpn_id = ? AND (? = 'admin' OR owner_id = ?)",
      )
      .run(workspaceId, vpnId, actor.role, actor.id);
    if (result.changes)
      this.audit(actor.username, "vpn.detach", workspaceId, "success");
    return result.changes > 0;
  }
  deleteWorkspace(actor: Actor, id: string): boolean {
    return this.#transaction(() => {
      if (!this.canAccess(actor, id)) return false;
      const deleted = this.#db
        .prepare("DELETE FROM workspaces WHERE id = ?")
        .run(id);
      if (!deleted.changes) return false;
      this.audit(actor.username, "workspace.delete", id, "success");
      return true;
    });
  }

  session(actor: Actor, workspaceId: string, sessionId: string) {
    if (!this.canAccess(actor, workspaceId)) return;
    return this.#db
      .prepare(
        "SELECT id, name, CASE WHEN archived_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', archived_at / 1000.0, 'unixepoch') END AS archivedAt, COALESCE(folder, '') AS folder FROM workspace_sessions WHERE id = ? AND workspace_id = ?",
      )
      .get(sessionId, workspaceId) as
      | PublicWorkspace["sessions"][number]
      | undefined;
  }

  activeSession(actor: Actor, workspaceId: string, sessionId: string) {
    const session = this.session(actor, workspaceId, sessionId);
    return session?.archivedAt === null ? session : undefined;
  }

  createWorkspaceSession(
    actor: Actor,
    workspaceId: string,
    name?: string,
    folder = "",
  ) {
    return this.#transaction(() => {
      if (!this.canAccess(actor, workspaceId)) return;
      const row = this.#db
        .prepare(
          "SELECT COUNT(*) AS count FROM workspace_sessions WHERE workspace_id = ?",
        )
        .get(workspaceId) as { count: number };
      const session = {
        id: randomUUID(),
        name: name ?? `Session ${row.count + 1}`,
        archivedAt: null,
        folder,
      };
      this.#db
        .prepare(
          "INSERT INTO workspace_sessions (id, workspace_id, name, created_at, archived_at, folder) VALUES (?, ?, ?, ?, NULL, ?)",
        )
        .run(session.id, workspaceId, session.name, Date.now(), folder);
      this.audit(
        actor.username,
        "workspace.session.create",
        session.id,
        "success",
      );
      return session;
    });
  }

  renameWorkspaceSession(
    actor: Actor,
    workspaceId: string,
    sessionId: string,
    name: string,
  ) {
    return this.#transaction(() => {
      if (!this.canAccess(actor, workspaceId)) return;
      const changed = this.#db
        .prepare(
          "UPDATE workspace_sessions SET name = ? WHERE id = ? AND workspace_id = ?",
        )
        .run(name, sessionId, workspaceId);
      if (!changed.changes) return;
      this.audit(
        actor.username,
        "workspace.session.rename",
        sessionId,
        "success",
      );
      return this.session(actor, workspaceId, sessionId);
    });
  }

  setWorkspaceSessionArchived(
    actor: Actor,
    workspaceId: string,
    sessionId: string,
    archived: boolean,
  ) {
    return this.#transaction(() => {
      if (!this.canAccess(actor, workspaceId)) return;
      const changed = this.#db
        .prepare(
          "UPDATE workspace_sessions SET archived_at = ? WHERE id = ? AND workspace_id = ?",
        )
        .run(archived ? Date.now() : null, sessionId, workspaceId);
      if (!changed.changes) return;
      this.audit(
        actor.username,
        archived ? "workspace.session.archive" : "workspace.session.restore",
        sessionId,
        "success",
      );
      if (archived) this.#ensureActiveSession(actor, workspaceId);
      return this.session(actor, workspaceId, sessionId);
    });
  }

  deleteWorkspaceSession(actor: Actor, workspaceId: string, sessionId: string) {
    return this.#transaction(() => {
      if (!this.canAccess(actor, workspaceId)) return false;
      const deleted = this.#db
        .prepare(
          "DELETE FROM workspace_sessions WHERE id = ? AND workspace_id = ?",
        )
        .run(sessionId, workspaceId);
      if (!deleted.changes) return false;
      this.audit(
        actor.username,
        "workspace.session.delete",
        sessionId,
        "success",
      );
      this.#ensureActiveSession(actor, workspaceId);
      return true;
    });
  }

  #ensureActiveSession(actor: Actor, workspaceId: string): void {
    const active = this.#db
      .prepare(
        "SELECT 1 FROM workspace_sessions WHERE workspace_id = ? AND archived_at IS NULL LIMIT 1",
      )
      .get(workspaceId);
    if (active) return;
    const { count } = this.#db
      .prepare(
        "SELECT COUNT(*) AS count FROM workspace_sessions WHERE workspace_id = ?",
      )
      .get(workspaceId) as { count: number };
    const replacement = randomUUID();
    this.#db
      .prepare(
        "INSERT INTO workspace_sessions (id, workspace_id, name, created_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
      )
      .run(replacement, workspaceId, `Session ${count + 1}`, Date.now());
    this.audit(
      actor.username,
      "workspace.session.create",
      replacement,
      "success",
    );
  }

  audit(
    actorUsername: string,
    action: string,
    target: string,
    outcome: Outcome,
  ) {
    this.#db
      .prepare(
        "INSERT INTO audit (at, actor_username, action, target, outcome) VALUES (?, ?, ?, ?, ?)",
      )
      .run(new Date().toISOString(), actorUsername, action, target, outcome);
  }

  recentAudit() {
    return this.#db
      .prepare(
        "SELECT id, at, actor_username AS actorUsername, action, target, outcome FROM audit ORDER BY id DESC LIMIT 100",
      )
      .all();
  }
}
