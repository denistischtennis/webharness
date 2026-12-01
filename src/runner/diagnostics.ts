interface ErrorShape {
  name?: unknown;
  code?: unknown;
}

/** Log only failure class/code; provider messages and stacks may contain secrets. */
export function logAdapterFailure(context: string, failure: unknown): void {
  const shape =
    failure && typeof failure === "object" ? (failure as ErrorShape) : null;
  const name = typeof shape?.name === "string" ? shape.name : typeof failure;
  const code =
    typeof shape?.code === "string" || typeof shape?.code === "number"
      ? String(shape.code)
      : "unknown";
  console.error(`[adapter:${context}] ${name} (${code})`);
}
