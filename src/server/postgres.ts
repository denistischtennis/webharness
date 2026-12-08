import { PGlite } from "@electric-sql/pglite";
import { Pool, type PoolClient } from "pg";

export interface QueryResult<T> {
  rows: T[];
  affectedRows: number;
}

export interface Transaction {
  query<T>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Postgres extends Transaction {
  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const result = <T>(value: {
  rows: T[];
  rowCount?: number | null;
}): QueryResult<T> => ({
  rows: value.rows,
  affectedRows: value.rowCount ?? 0,
});

class NativePostgres implements Postgres {
  readonly #pool: Pool;

  constructor(url: string) {
    this.#pool = new Pool({
      connectionString: url,
      max: 10,
      // A partitioned database must fail requests instead of pinning HTTP
      // handlers and SSE streams forever while waiting for a connection.
      connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
    });
    this.#pool.on("error", () => undefined);
  }

  async query<T>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    return result(await this.#pool.query(text, params)) as QueryResult<T>;
  }

  async transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const value = await run(new NativeTransaction(client));
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

class NativeTransaction implements Transaction {
  readonly #client: PoolClient;

  constructor(client: PoolClient) {
    this.#client = client;
  }

  async query<T>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    return result(await this.#client.query(text, params)) as QueryResult<T>;
  }
}

class EmbeddedPostgres implements Postgres {
  readonly #db: PGlite;

  constructor(path: string) {
    this.#db = new PGlite(path);
  }

  async query<T>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    const value = await this.#db.query<T>(text, params);
    return { rows: value.rows, affectedRows: value.affectedRows ?? 0 };
  }

  async transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.#db.transaction(async (tx) =>
      run({
        query: async <Row>(text: string, params: unknown[] = []) => {
          const value = await tx.query<Row>(text, params);
          return { rows: value.rows, affectedRows: value.affectedRows ?? 0 };
        },
      }),
    );
  }

  async close(): Promise<void> {
    await this.#db.close();
  }
}

export async function openPostgres(
  env: NodeJS.ProcessEnv,
  fallbackPath: string,
): Promise<Postgres> {
  const url = env.DATABASE_URL;
  if (url) return new NativePostgres(url);
  if (env.NODE_ENV === "test") return new EmbeddedPostgres(fallbackPath);
  throw new Error("DATABASE_URL is required in accounts mode.");
}
