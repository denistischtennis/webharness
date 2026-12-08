import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

/** Minimal bidirectional JSON-RPC transport for `codex app-server` stdio. */
export class CodexRpc {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    }
  >();
  #notification: (method: string, params: unknown) => void = () => undefined;
  #request: (
    id: number | string,
    method: string,
    params: unknown,
  ) => Promise<unknown> = async () => ({});
  #onClose: (reason: Error) => void = () => undefined;
  #nextId = 1;
  #closed = false;

  constructor(
    child: ChildProcessWithoutNullStreams,
    notification: (method: string, params: unknown) => void,
    request: (
      id: number | string,
      method: string,
      params: unknown,
    ) => Promise<unknown>,
    onClose: (reason: Error) => void,
  ) {
    this.#child = child;
    this.#notification = notification;
    this.#request = request;
    this.#onClose = onClose;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    void (async () => {
      for await (const line of lines) {
        let message: RpcMessage;
        try {
          message = JSON.parse(line) as RpcMessage;
        } catch {
          continue;
        }
        if (message.id !== undefined && message.method) {
          void this.#respond(message.id, message.method, message.params);
          continue;
        }
        if (typeof message.id === "number") {
          const pending = this.#pending.get(message.id);
          if (!pending) continue;
          this.#pending.delete(message.id);
          if (message.error)
            pending.reject(
              new Error(message.error.message ?? "Codex RPC failed."),
            );
          else pending.resolve(message.result);
          continue;
        }
        if (message.method) this.#notification(message.method, message.params);
      }
      this.close(new Error("Codex app-server disconnected."));
    })();
    child.once("error", (error) =>
      this.close(
        error instanceof Error ? error : new Error("Codex app-server failed."),
      ),
    );
    child.stdin.on("error", () =>
      this.close(new Error("Codex app-server stdin failed.")),
    );
    child.once("exit", () => this.close(new Error("Codex app-server exited.")));
  }

  async #respond(id: number | string, method: string, params: unknown) {
    try {
      this.#write({ id, result: await this.#request(id, method, params) });
    } catch (error) {
      this.#write({
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : "Request failed.",
        },
      });
    }
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("Codex RPC is closed."));
    const id = this.#nextId++;
    const deferred = Promise.withResolvers<unknown>();
    this.#pending.set(id, deferred);
    this.#write({ id, method, params });
    return deferred.promise as Promise<T>;
  }

  notify(method: string, params: unknown): void {
    if (!this.#closed) this.#write({ method, params });
  }

  close(reason: Error = new Error("Codex RPC closed.")): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.reject(reason);
    this.#pending.clear();
    this.#onClose(reason);
  }

  #write(message: RpcMessage): void {
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}
