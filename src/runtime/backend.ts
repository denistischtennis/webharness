import type { ChildProcess } from "node:child_process";
import type { WorkspaceIsolation } from "../shared/portal.ts";
import type {
  RuntimeDiagnostic,
  WorkspaceRegistrationInput,
} from "../shared/runtime.ts";

export type WorkspaceStatusValue = "stopped" | "running";

/** Opaque execution target owned by one workspace. */
export interface WorkspaceHandle {
  /** Backend-specific execution target: sandbox name or container name. */
  readonly id: string;
  /** Portable workspace identity used to dispatch across backends. */
  readonly workspaceId: string;
  readonly isolation: WorkspaceIsolation;
}

/** One task at a time per workspace; callers never race lifecycle commands. */
export interface WorkspaceRuntime {
  status(rawId: string): Promise<WorkspaceStatusValue>;
  diagnostic(rawId: string): Promise<RuntimeDiagnostic>;
  start(rawId: string): Promise<WorkspaceStatusValue>;
  waitUntilReady(rawId: string, sessionId: string): Promise<void>;
  waitUntilRunnerReady(rawId: string): Promise<void>;
  stop(rawId: string): Promise<WorkspaceStatusValue>;
  delete(rawId: string): Promise<void>;
  requireRunning(rawId: string): Promise<WorkspaceHandle>;
  runnerBusy(rawId: string): Promise<boolean>;
  execCapture(
    handle: WorkspaceHandle,
    argv: readonly string[],
    input?: string,
  ): Promise<{ code: number | null; stdout: Buffer }>;
  execStream(handle: WorkspaceHandle, argv: readonly string[]): ChildProcess;
  register(input: WorkspaceRegistrationInput): Promise<void>;
  setAutoStop(rawId: string, enabled: boolean): void;
  touch(rawId: string): void;
  connect(rawId: string, activity?: "active" | "passive"): () => void;
  sweepIdle(now?: number): Promise<string[]>;
  close(): void;
  verify(): Promise<void>;
}

/** The request conflicts with the current workspace or configuration. */
export class ConflictError extends Error {
  override readonly name = "ConflictError";
}
