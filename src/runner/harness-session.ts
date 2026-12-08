import type {
  PermissionInput,
  PromptInput,
  SessionConfigInput,
  SessionSnapshot,
  SteerInput,
  SubagentActionInput,
} from "../shared/session.ts";
import type {
  NativeHistoryInput,
  NativeHistoryResponse,
} from "../shared/session-lifecycle.ts";

export type PromptAdmission =
  | "accepted"
  | "busy"
  | "conflict"
  | "unavailable"
  | "unsupported";
export type SteerAdmission = "accepted" | "conflict" | "unavailable";

/** Runner-owned live session contract shared by native harness adapters. */
export interface HarnessSession {
  readonly nativeSessionId: string | null;
  readonly busy: boolean;
  readonly ready: boolean;
  readonly starting: boolean;
  prompt(input: PromptInput): Promise<PromptAdmission>;
  snapshot(): SessionSnapshot;
  start(): Promise<boolean>;
  restart(): Promise<boolean>;
  subscribe(listener: (frame: string) => void): () => void;
  steer(input: SteerInput): Promise<SteerAdmission>;
  configure(input: SessionConfigInput): Promise<boolean>;
  cancel(id: string): Promise<boolean>;
  stop(): Promise<boolean>;
  subagentAction(input: SubagentActionInput): Promise<boolean>;
  reply(input: PermissionInput): boolean;
  history(input: NativeHistoryInput): Promise<NativeHistoryResponse | null>;
  deleteNative(removeNative: boolean): Promise<boolean>;
  close(): void;
}
