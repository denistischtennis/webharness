import createClient from "openapi-fetch";
import type { z } from "zod";
import type { paths } from "../shared/generated/api-types.ts";

/**
 * Typed API client generated from the OpenAPI document (Batch 13).
 * Paths, methods, params, and bodies are checked against
 * `src/shared/generated/api-types.ts` at compile time; response payloads are
 * still validated by the zod schemas at each call site via
 * parsePortalResponse. Workspace-scoped proxy routes
 * (chat/files/terminals SSE and uploads) are not in the document and keep
 * using raw fetch at their call sites.
 */
export const api = createClient<paths>({ baseUrl: "" });

type UnwrapResult<T> = {
  data?: T;
  error?: unknown;
  response: Response;
};

/**
 * Awaits an openapi-fetch call, throwing the server-provided error message
 * (the API's `{error}` envelope) exactly like the previous hand-rolled
 * request helper did.
 */
export async function unwrap<T>(call: Promise<UnwrapResult<T>>): Promise<T> {
  const { data, error } = await call;
  if (error !== undefined) {
    const message = (error as { error?: unknown })?.error;
    throw new Error(
      typeof message === "string" ? message : "The request was rejected.",
    );
  }
  return data as T;
}

/**
 * Raw request helper for schemaless proxy pass-through routes (workspace
 * file/git operations forwarded to the runner), which are intentionally
 * absent from the OpenAPI document. Prefer the typed `api` client for
 * everything it covers.
 */
export async function rawRequest(
  method: "GET" | "POST",
  path: string,
  body: object = {},
): Promise<unknown> {
  const response = await fetch(`/api${path}`, {
    method,
    ...(method === "GET"
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : "The request was rejected.",
    );
  return payload;
}

export function parsePortalResponse<T extends z.ZodType>(
  schema: T,
  payload: unknown,
): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) throw new Error("Invalid API response.");
  return result.data;
}
