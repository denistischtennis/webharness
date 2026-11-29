import {
  deleteSession,
  getSessionMessages,
  type Options,
  type Query,
  query,
  type SDKMessage,
  type SDKUserMessage,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";

export interface ClaudeQuery extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  close(): void;
}

export interface ClaudeNative {
  query(prompt: AsyncIterable<SDKUserMessage>, options: Options): ClaudeQuery;
  history(sessionId: string, cwd: string): Promise<SessionMessage[]>;
  delete(sessionId: string, cwd: string): Promise<void>;
}

/** Official Claude Agent SDK boundary; tests replace this interface, not the SDK. */
export const claudeNative: ClaudeNative = {
  query: (prompt, options) => query({ prompt, options }) as Query,
  history: (sessionId, cwd) => getSessionMessages(sessionId, { dir: cwd }),
  delete: async (sessionId, cwd) => {
    await deleteSession(sessionId, { dir: cwd });
  },
};
