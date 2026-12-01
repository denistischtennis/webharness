import type { z } from "zod";

/** One request against the account API; throws the server-provided error message. */
export async function portalRequest(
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
