export function gatewayModelsConfig(gatewayUrl: string): string {
  const baseUrl = new URL("/model-gateway/v1", gatewayUrl).href;
  return [
    "providers:",
    "  workspace-harness:",
    `    baseUrl: ${JSON.stringify(baseUrl)}`,
    "    apiKey: WH_MODEL_GATEWAY_KEY",
    "    api: openai-completions",
    "    discovery:",
    "      type: openai-models-list",
    "",
  ].join("\n");
}
