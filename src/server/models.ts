import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { type HarnessId, harnessRegistry } from "../shared/harness.ts";
import {
  type AccountModelInput,
  type CustomProviderInput,
  customModelInput,
  type ModelCatalog,
  type ProviderCatalog,
  type PublicAccount,
} from "../shared/portal.ts";
import {
  type CustomProviderDefinition,
  type GatewayConfig,
  publicModels,
  publicProviders,
  resolveModel,
} from "./model-config.ts";
import type { Postgres, Transaction } from "./postgres.ts";
import type { SecretBox } from "./secrets.ts";

interface ModelRow {
  model: string | null;
  budget_usd: string | null;
  spend_usd: string;
  credentials_active: boolean;
}

export interface ModelState {
  model: string | null;
  budgetUsd: number | null;
  spendUsd: number;
  credentialsActive: boolean;
}

const emptyState: ModelState = {
  model: null,
  budgetUsd: null,
  spendUsd: 0,
  credentialsActive: false,
};

interface WorkspaceSpendRow {
  spend_usd: string;
}
interface UsageRow {
  id: string;
  at: string;
  workspace_id: string;
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string;
}
export interface WorkspaceModelAccess {
  workspaceId: string;
  accountId: string;
  model: string;
  models: string[];
}
export interface ProviderCredential {
  providerId: string;
  auth: "api_key" | "oauth" | "none";
  secret: string;
}
export interface AccountResolvedModel {
  provider: CustomProviderDefinition;
  model: CustomProviderDefinition["models"][number];
}

function state(row: ModelRow | undefined): ModelState {
  if (!row) return emptyState;
  return {
    model: row.model,
    budgetUsd: row.budget_usd === null ? null : Number(row.budget_usd),
    spendUsd: Number(row.spend_usd),
    credentialsActive: row.credentials_active,
  };
}

export class ModelAccounts {
  readonly #db: Postgres;
  readonly #gateway: GatewayConfig;
  readonly #secret: string;
  readonly #box: SecretBox;

  constructor(
    db: Postgres,
    gateway: GatewayConfig,
    secret: string,
    box: SecretBox,
  ) {
    if (Buffer.byteLength(secret) < 32) {
      throw new Error("WH_GATEWAY_SECRET must contain at least 32 bytes.");
    }
    this.#db = db;
    this.#gateway = gateway;
    this.#secret = secret;
    this.#box = box;
  }

  async migrate(): Promise<void> {
    await this.#db.query(`
      CREATE TABLE IF NOT EXISTS account_models (
        account_id uuid PRIMARY KEY,
        model text,
        budget_usd numeric(14,6),
        spend_usd numeric(14,6) NOT NULL DEFAULT 0,
        reserved_usd numeric(14,6) NOT NULL DEFAULT 0,
        credentials_active boolean NOT NULL DEFAULT false,
        CHECK (budget_usd IS NULL OR budget_usd >= 0),
        CHECK (spend_usd >= 0),
        CHECK (reserved_usd >= 0)
      )
    `);
    await this.#db.query(`
      CREATE TABLE IF NOT EXISTS model_workspaces (
        workspace_id uuid PRIMARY KEY,
        account_id uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        harness text NOT NULL DEFAULT 'omp'
      )
    `);
    await this.#db.query(`
      CREATE TABLE IF NOT EXISTS workspace_spend (
        workspace_id uuid PRIMARY KEY,
        spend_usd numeric(14,6) NOT NULL DEFAULT 0,
        CHECK (spend_usd >= 0)
      )
    `);
    await this.#db.query(`
      CREATE TABLE IF NOT EXISTS provider_connections (
        account_id uuid NOT NULL,
        provider_id text NOT NULL,
        auth text NOT NULL CHECK (auth IN ('api_key', 'oauth')),
        credential text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id, provider_id)
      )
    `);
    await this.#db.query(`
      CREATE TABLE IF NOT EXISTS custom_providers (
        account_id uuid NOT NULL,
        provider_id text NOT NULL,
        name text NOT NULL,
        base_url text NOT NULL,
        auth text NOT NULL CHECK (auth IN ('api_key', 'none')),
        api_format text NOT NULL DEFAULT 'openai' CHECK (api_format IN ('openai', 'anthropic')),
        models_json text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id, provider_id)
      )
    `);
    await this.#db.query(`
      CREATE TABLE IF NOT EXISTS usage_events (
        id uuid PRIMARY KEY,
        at timestamptz NOT NULL DEFAULT now(),
        account_id uuid NOT NULL,
        workspace_id uuid NOT NULL,
        model text NOT NULL,
        input_tokens integer,
        output_tokens integer,
        cost_usd numeric(14,6) NOT NULL,
        CHECK (input_tokens IS NULL OR input_tokens >= 0),
        CHECK (output_tokens IS NULL OR output_tokens >= 0),
        CHECK (cost_usd >= 0)
      )
    `);
    await this.#db.query(
      "CREATE INDEX IF NOT EXISTS usage_events_account_at ON usage_events(account_id, at DESC)",
    );
    await this.#db.query(
      "ALTER TABLE model_workspaces ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'omp'",
    );
    await this.#db.query(
      "ALTER TABLE custom_providers ADD COLUMN IF NOT EXISTS api_format text NOT NULL DEFAULT 'openai'",
    );
  }

  /**
   * Reservations only live for the duration of an in-process gateway request.
   * A crash or hard restart leaves them behind and permanently consumes
   * budget, so clear them when the single gateway process starts.
   */
  async resetReservations(): Promise<void> {
    await this.#db.query(
      "UPDATE account_models SET reserved_usd = 0 WHERE reserved_usd <> 0",
    );
  }

  async close(): Promise<void> {
    await this.#db.close();
  }

  async ensureAccount(id: string): Promise<void> {
    await this.#db.query(
      "INSERT INTO account_models (account_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [id],
    );
  }

  async profile(id: string): Promise<ModelState> {
    const result = await this.#db.query<ModelRow>(
      "SELECT model, budget_usd, spend_usd, credentials_active FROM account_models WHERE account_id = $1",
      [id],
    );
    return state(result.rows[0]);
  }

  async workspaceSpend(workspaceId: string): Promise<number> {
    const result = await this.#db.query<WorkspaceSpendRow>(
      "SELECT spend_usd FROM workspace_spend WHERE workspace_id = $1",
      [workspaceId],
    );
    return Number(result.rows[0]?.spend_usd ?? 0);
  }

  async healthy(): Promise<boolean> {
    try {
      await this.#db.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async usageReport(
    accountId: string,
    filters: {
      workspaceId?: string;
      model?: string;
      from?: string;
      to?: string;
      limit: number;
    },
  ) {
    const clauses = ["account_id = $1"];
    const params: unknown[] = [accountId];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      clauses.push(`${sql} $${params.length}`);
    };
    if (filters.workspaceId) add("workspace_id =", filters.workspaceId);
    if (filters.model) add("model =", filters.model);
    if (filters.from) add("at >=", filters.from);
    if (filters.to) add("at <=", filters.to);
    params.push(filters.limit);
    const result = await this.#db.query<UsageRow>(
      `SELECT id, at, workspace_id, model, input_tokens, output_tokens, cost_usd
       FROM usage_events WHERE ${clauses.join(" AND ")}
       ORDER BY at DESC LIMIT $${params.length}`,
      params,
    );
    const profile = await this.profile(accountId);
    return {
      budgetUsd: profile.budgetUsd,
      spendUsd: profile.spendUsd,
      thresholds: [50, 80, 95].map((percent) => ({
        percent: String(percent) as "50" | "80" | "95",
        reached:
          profile.budgetUsd !== null &&
          profile.budgetUsd > 0 &&
          profile.spendUsd / profile.budgetUsd >= percent / 100,
      })),
      entries: result.rows.map((row) => ({
        id: row.id,
        at: new Date(row.at).toISOString(),
        workspaceId: row.workspace_id,
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        costUsd: Number(row.cost_usd),
      })),
    };
  }

  async deleteUsage(accountId: string, before: string): Promise<number> {
    return (
      await this.#db.query(
        "DELETE FROM usage_events WHERE account_id = $1 AND at < $2",
        [accountId, before],
      )
    ).affectedRows;
  }

  async profiles(ids: string[]): Promise<Record<string, ModelState>> {
    if (!ids.length) return {};
    const result = await this.#db.query<ModelRow & { account_id: string }>(
      "SELECT account_id, model, budget_usd, spend_usd, credentials_active FROM account_models WHERE account_id = ANY($1::uuid[])",
      [ids],
    );
    return Object.fromEntries(
      result.rows.map((row) => [row.account_id, state(row)]),
    );
  }

  async configure(
    accountId: string,
    input: AccountModelInput,
  ): Promise<ModelState> {
    const configured = await this.resolveAccountModel(accountId, input.model);
    if (!configured) throw new Error("Unknown model.");
    if (
      configured.provider.auth !== "none" &&
      !(await this.hasProvider(accountId, configured.provider.id))
    ) {
      throw new Error("Provider is not connected for this account.");
    }
    const result = await this.#db.query<ModelRow>(
      `INSERT INTO account_models (account_id, model, credentials_active)
       VALUES ($1, $2, true)
       ON CONFLICT (account_id) DO UPDATE
       SET model = EXCLUDED.model,
           credentials_active = CASE
             WHEN account_models.credentials_active = false
              AND account_models.model IS NOT NULL
             THEN false
             ELSE true
           END
       RETURNING model, budget_usd, spend_usd, credentials_active`,
      [accountId, input.model],
    );
    return state(result.rows[0]);
  }

  async setBudget(
    accountId: string,
    budgetUsd: number | null,
  ): Promise<ModelState> {
    const result = await this.#db.query<ModelRow>(
      `INSERT INTO account_models (account_id, budget_usd) VALUES ($1, $2)
       ON CONFLICT (account_id) DO UPDATE SET budget_usd = EXCLUDED.budget_usd
       RETURNING model, budget_usd, spend_usd, credentials_active`,
      [accountId, budgetUsd],
    );
    return state(result.rows[0]);
  }

  async connectProvider(
    accountId: string,
    providerId: string,
    auth: "api_key" | "oauth" | "none",
    secret: string,
  ): Promise<void> {
    const provider = this.#gateway.providers.find(
      ({ id }) => id === providerId,
    );
    if (!provider || provider.auth !== auth || auth === "none")
      throw new Error("Unknown provider.");
    await this.ensureAccount(accountId);
    await this.#db.query(
      `INSERT INTO provider_connections (account_id, provider_id, auth, credential)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id, provider_id) DO UPDATE
       SET auth = EXCLUDED.auth, credential = EXCLUDED.credential, created_at = now()`,
      [accountId, providerId, auth, this.#box.seal(secret)],
    );
  }

  async disconnectProvider(
    accountId: string,
    providerId: string,
  ): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      const deleted = await tx.query(
        "DELETE FROM provider_connections WHERE account_id = $1 AND provider_id = $2",
        [accountId, providerId],
      );
      await tx.query(
        `UPDATE account_models SET model = NULL, credentials_active = false
         WHERE account_id = $1 AND model LIKE $2`,
        [accountId, `${providerId}/%`],
      );
      return deleted.affectedRows > 0;
    });
  }

  async connectedProviders(accountId: string): Promise<Set<string>> {
    const result = await this.#db.query<{ provider_id: string }>(
      "SELECT provider_id FROM provider_connections WHERE account_id = $1",
      [accountId],
    );
    return new Set(result.rows.map(({ provider_id }) => provider_id));
  }

  async customProviders(
    accountId: string,
  ): Promise<CustomProviderDefinition[]> {
    const result = await this.#db.query<{
      provider_id: string;
      name: string;
      base_url: string;
      api_format: "openai" | "anthropic";
      auth: "api_key" | "none";
      models_json: string;
    }>(
      `SELECT provider_id, name, base_url, api_format, auth, models_json
       FROM custom_providers WHERE account_id = $1 ORDER BY name, provider_id`,
      [accountId],
    );
    return result.rows.map((row) => ({
      id: row.provider_id,
      name: row.name,
      baseUrl: row.base_url,
      apiFormat: row.api_format,
      auth: row.auth,
      models: z.array(customModelInput).parse(JSON.parse(row.models_json)),
    }));
  }

  async catalogs(accountId: string): Promise<{
    providers: ProviderCatalog;
    models: ModelCatalog;
  }> {
    const [custom, connected] = await Promise.all([
      this.customProviders(accountId),
      this.connectedProviders(accountId),
    ]);
    const providers = [
      ...publicProviders(this.#gateway, connected),
      ...custom.map((provider) => ({
        id: provider.id,
        name: provider.name,
        auth: provider.auth,
        baseUrl: provider.baseUrl,
        apiFormat: provider.apiFormat,
        connected: provider.auth === "none" || connected.has(provider.id),
        custom: true,
      })),
    ];
    const models = [
      ...publicModels(this.#gateway),
      ...custom.flatMap((provider) =>
        provider.models.map((model) => ({
          ...model,
          apiFormat: provider.apiFormat,
          id: `${provider.id}/${model.id}`,
          providerId: provider.id,
          custom: true,
        })),
      ),
    ];
    return { providers, models };
  }

  async saveCustomProvider(
    accountId: string,
    input: CustomProviderInput,
  ): Promise<void> {
    if (this.#gateway.providers.some(({ id }) => id === input.id))
      throw new Error("Provider ID is reserved by the operator.");
    await this.ensureAccount(accountId);
    await this.#db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO custom_providers
          (account_id, provider_id, name, base_url, api_format, auth, models_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (account_id, provider_id) DO UPDATE
         SET name = EXCLUDED.name, base_url = EXCLUDED.base_url,
             api_format = EXCLUDED.api_format, auth = EXCLUDED.auth,
             models_json = EXCLUDED.models_json, updated_at = now()`,
        [
          accountId,
          input.id,
          input.name,
          input.baseUrl,
          input.apiFormat,
          input.auth,
          JSON.stringify(input.models),
        ],
      );
      if (input.auth === "none") {
        await tx.query(
          `DELETE FROM provider_connections
           WHERE account_id = $1 AND provider_id = $2`,
          [accountId, input.id],
        );
      } else if (input.apiKey) {
        await tx.query(
          `INSERT INTO provider_connections (account_id, provider_id, auth, credential)
           VALUES ($1, $2, 'api_key', $3)
           ON CONFLICT (account_id, provider_id) DO UPDATE
           SET auth = 'api_key', credential = EXCLUDED.credential, created_at = now()`,
          [accountId, input.id, this.#box.seal(input.apiKey)],
        );
      }
    });
  }

  async deleteCustomProvider(
    accountId: string,
    providerId: string,
  ): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      await tx.query(
        "DELETE FROM provider_connections WHERE account_id = $1 AND provider_id = $2",
        [accountId, providerId],
      );
      await tx.query(
        `UPDATE account_models SET model = NULL, credentials_active = false
         WHERE account_id = $1 AND model LIKE $2`,
        [accountId, `${providerId}/%`],
      );
      const deleted = await tx.query(
        "DELETE FROM custom_providers WHERE account_id = $1 AND provider_id = $2",
        [accountId, providerId],
      );
      return deleted.affectedRows > 0;
    });
  }

  async resolveAccountModel(
    accountId: string,
    id: string,
  ): Promise<AccountResolvedModel | undefined> {
    const fixed = resolveModel(this.#gateway, id);
    if (fixed) return fixed;
    const separator = id.indexOf("/");
    if (separator < 1) return;
    const provider = (await this.customProviders(accountId)).find(
      ({ id: candidate }) => candidate === id.slice(0, separator),
    );
    const model = provider?.models.find(
      ({ id: candidate }) => candidate === id.slice(separator + 1),
    );
    return provider && model ? { provider, model } : undefined;
  }

  async providerCredential(
    accountId: string,
    providerId: string,
  ): Promise<ProviderCredential | undefined> {
    const result = await this.#db.query<{
      auth: "api_key" | "oauth" | "none";
      credential: string;
    }>(
      `SELECT auth, credential FROM provider_connections
       WHERE account_id = $1 AND provider_id = $2`,
      [accountId, providerId],
    );
    const row = result.rows[0];
    return row
      ? { providerId, auth: row.auth, secret: this.#box.open(row.credential) }
      : undefined;
  }

  async hasProvider(accountId: string, providerId: string): Promise<boolean> {
    const result = await this.#db.query(
      "SELECT 1 FROM provider_connections WHERE account_id = $1 AND provider_id = $2",
      [accountId, providerId],
    );
    return result.rows.length > 0;
  }

  async registerWorkspace(
    accountId: string,
    workspaceId: string,
    harness: HarnessId = "omp",
  ): Promise<void> {
    await this.ensureAccount(accountId);
    await this.#db.query(
      `INSERT INTO model_workspaces (workspace_id, account_id, harness) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id) DO UPDATE SET harness = EXCLUDED.harness`,
      [workspaceId, accountId, harness],
    );
    await this.#db.query(
      "INSERT INTO workspace_spend (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [workspaceId],
    );
  }

  async forgetWorkspace(workspaceId: string): Promise<void> {
    await this.#db.query(
      "DELETE FROM model_workspaces WHERE workspace_id = $1",
      [workspaceId],
    );
    await this.#db.query(
      "DELETE FROM workspace_spend WHERE workspace_id = $1",
      [workspaceId],
    );
  }

  async revoke(accountId: string): Promise<boolean> {
    const result = await this.#db.query(
      "UPDATE account_models SET credentials_active = false WHERE account_id = $1",
      [accountId],
    );
    return result.affectedRows > 0;
  }

  /** Undo an administrator model revocation without changing the model. */
  async restore(accountId: string): Promise<boolean> {
    const result = await this.#db.query(
      "UPDATE account_models SET credentials_active = true WHERE account_id = $1 AND model IS NOT NULL",
      [accountId],
    );
    return result.affectedRows > 0;
  }

  workspaceKey(workspaceId: string): string {
    const signature = createHmac("sha256", this.#secret)
      .update(workspaceId)
      .digest("base64url");
    return `wh_${workspaceId}_${signature}`;
  }

  async authenticate(key: string): Promise<WorkspaceModelAccess> {
    const match = /^wh_([0-9a-f-]{36})_([\w-]{43})$/.exec(key);
    if (!match?.[1] || !match[2])
      throw new Error("Invalid workspace credential.");
    const expected = this.workspaceKey(match[1]);
    if (!timingSafeEqual(Buffer.from(key), Buffer.from(expected))) {
      throw new Error("Invalid workspace credential.");
    }
    const result = await this.#db.query<{
      workspace_id: string;
      account_id: string;
      model: string | null;
      credentials_active: boolean;
      harness: HarnessId;
    }>(
      `SELECT w.workspace_id, w.account_id, w.harness, a.model, a.credentials_active
       FROM model_workspaces w JOIN account_models a ON a.account_id = w.account_id
       WHERE w.workspace_id = $1`,
      [match[1]],
    );
    const row = result.rows[0];
    if (!row?.credentials_active || !row.model) {
      throw new Error("Model access is not active for this account.");
    }
    const requiredFormat = harnessRegistry[row.harness].modelApiFormat;
    const catalogs = await this.catalogs(row.account_id);
    const allowed = catalogs.models
      .filter(({ apiFormat }) => apiFormat === requiredFormat)
      .map(({ id }) => id);
    if (!allowed.length) {
      throw new Error("No model supports this workspace harness.");
    }
    const model = allowed.includes(row.model) ? row.model : allowed[0];
    if (!model)
      throw new Error("No connected model supports this workspace harness.");
    return {
      workspaceId: row.workspace_id,
      accountId: row.account_id,
      model,
      models: [model, ...allowed.filter((candidate) => candidate !== model)],
    };
  }

  async reserve(accountId: string, amount: number): Promise<boolean> {
    return this.#db.transaction(async (tx) => {
      const row = await locked(tx, accountId);
      if (!row?.credentials_active || !row.model) return false;
      const budget = row.budget_usd === null ? null : Number(row.budget_usd);
      const committed = Number(row.spend_usd) + Number(row.reserved_usd);
      if (budget !== null && committed + amount > budget) return false;
      await tx.query(
        "UPDATE account_models SET reserved_usd = reserved_usd + $2 WHERE account_id = $1",
        [accountId, amount],
      );
      return true;
    });
  }

  async settle(
    accountId: string,
    workspaceId: string,
    model: string,
    reserved: number,
    actual: number,
    usage?: { inputTokens?: number; outputTokens?: number },
  ): Promise<void> {
    await this.#db.transaction(async (tx) => {
      await tx.query(
        `UPDATE account_models
         SET reserved_usd = GREATEST(0, reserved_usd - $2), spend_usd = spend_usd + $3
         WHERE account_id = $1`,
        [accountId, reserved, actual],
      );
      if (actual > 0)
        await tx.query(
          "UPDATE workspace_spend SET spend_usd = spend_usd + $2 WHERE workspace_id = $1",
          [workspaceId, actual],
        );
      await tx.query(
        `INSERT INTO usage_events
         (id, account_id, workspace_id, model, input_tokens, output_tokens, cost_usd)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          randomUUID(),
          accountId,
          workspaceId,
          model,
          usage?.inputTokens ?? null,
          usage?.outputTokens ?? null,
          actual,
        ],
      );
    });
  }

  account(
    account: Pick<PublicAccount, "id" | "username" | "role">,
    model: ModelState,
  ): PublicAccount {
    return { ...account, ...model };
  }
}

async function locked(tx: Transaction, accountId: string) {
  const result = await tx.query<ModelRow & { reserved_usd: string }>(
    `SELECT model, budget_usd, spend_usd, reserved_usd, credentials_active
     FROM account_models WHERE account_id = $1 FOR UPDATE`,
    [accountId],
  );
  return result.rows[0];
}
