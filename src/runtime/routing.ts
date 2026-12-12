import type { ChildProcess } from "node:child_process";
import type { WorkspaceIsolation } from "../shared/portal.ts";
import { workspaceId } from "../shared/portal.ts";
import type {
  RuntimeDiagnostic,
  WorkspaceRegistrationInput,
} from "../shared/runtime.ts";
import {
  ConflictError,
  type WorkspaceHandle,
  type WorkspaceRuntime,
  type WorkspaceStatusValue,
} from "./backend.ts";

/**
 * Stable per-workspace backend choice. The account API registers every ready
 * workspace before it serves requests, so an unknown workspace is a bug or a
 * provisioning race; only observational calls fall back to the sandbox backend
 * for compatibility with legacy ids.
 */
export class RoutingWorkspaceRuntime implements WorkspaceRuntime {
  readonly #sandboxes: WorkspaceRuntime;
  readonly #containers: WorkspaceRuntime;
  readonly #isolation = new Map<string, WorkspaceIsolation>();

  constructor(sandboxes: WorkspaceRuntime, containers: WorkspaceRuntime) {
    this.#sandboxes = sandboxes;
    this.#containers = containers;
  }

  #container(id: string): boolean {
    return this.#isolation.get(id) === "container";
  }

  #required(id: string): WorkspaceRuntime {
    const isolation = this.#isolation.get(id);
    if (isolation === undefined)
      throw new ConflictError("Workspace is not registered.");
    return isolation === "container" ? this.#containers : this.#sandboxes;
  }

  #optional(id: string): WorkspaceRuntime {
    return this.#container(id) ? this.#containers : this.#sandboxes;
  }

  async register(input: WorkspaceRegistrationInput): Promise<void> {
    const id = workspaceId.parse(input.id);
    const backend =
      input.isolation === "container" ? this.#containers : this.#sandboxes;
    await backend.register(input);
    this.#isolation.set(id, input.isolation);
  }

  async status(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    return this.#optional(id).status(id);
  }

  async diagnostic(rawId: string): Promise<RuntimeDiagnostic> {
    const id = workspaceId.parse(rawId);
    return this.#optional(id).diagnostic(id);
  }

  async start(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    return this.#required(id).start(id);
  }

  async waitUntilReady(rawId: string, sessionId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    await this.#required(id).waitUntilReady(id, sessionId);
  }

  async waitUntilRunnerReady(rawId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    await this.#required(id).waitUntilRunnerReady(id);
  }

  async stop(rawId: string): Promise<WorkspaceStatusValue> {
    const id = workspaceId.parse(rawId);
    return this.#required(id).stop(id);
  }

  async delete(rawId: string): Promise<void> {
    const id = workspaceId.parse(rawId);
    const isolation = this.#isolation.get(id);
    if (isolation === undefined) {
      const results = await Promise.allSettled([
        this.#sandboxes.delete(id),
        this.#containers.delete(id),
      ]);
      if (results.every(({ status }) => status === "rejected")) {
        const failure = results.find(({ status }) => status === "rejected");
        throw failure?.status === "rejected" ? failure.reason : undefined;
      }
    } else {
      await (isolation === "container"
        ? this.#containers
        : this.#sandboxes
      ).delete(id);
    }
    this.#isolation.delete(id);
  }

  async requireRunning(rawId: string): Promise<WorkspaceHandle> {
    const id = workspaceId.parse(rawId);
    return this.#required(id).requireRunning(id);
  }

  async runnerBusy(rawId: string): Promise<boolean> {
    const id = workspaceId.parse(rawId);
    const isolation = this.#isolation.get(id);
    if (isolation === undefined) return false;
    return (
      isolation === "container" ? this.#containers : this.#sandboxes
    ).runnerBusy(id);
  }

  execCapture(
    handle: WorkspaceHandle,
    argv: readonly string[],
    input?: string,
  ): Promise<{ code: number | null; stdout: Buffer }> {
    return this.#required(handle.workspaceId).execCapture(handle, argv, input);
  }

  execStream(handle: WorkspaceHandle, argv: readonly string[]): ChildProcess {
    return this.#required(handle.workspaceId).execStream(handle, argv);
  }

  setAutoStop(rawId: string, enabled: boolean): void {
    const id = workspaceId.parse(rawId);
    this.#required(id).setAutoStop(id, enabled);
  }

  touch(rawId: string): void {
    const id = workspaceId.parse(rawId);
    this.#optional(id).touch(id);
  }

  connect(
    rawId: string,
    activity: "active" | "passive" = "active",
  ): () => void {
    const id = workspaceId.parse(rawId);
    return this.#optional(id).connect(id, activity);
  }

  async sweepIdle(now?: number): Promise<string[]> {
    const stopped = await this.#sandboxes.sweepIdle(now);
    try {
      stopped.push(...(await this.#containers.sweepIdle(now)));
    } catch {
      // Container sweep failures must not keep sandbox workspaces awake.
    }
    return [...new Set(stopped)];
  }

  close(): void {
    this.#sandboxes.close();
    this.#containers.close();
    this.#isolation.clear();
  }

  async verify(): Promise<void> {
    await this.#sandboxes.verify();
  }
}
