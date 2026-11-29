import { readFile } from "node:fs/promises";
import { z } from "zod";
import { modelApiFormat } from "../shared/harness.ts";
import {
  type CustomModelInput,
  type ModelCatalog,
  modelCatalog,
  modelTokenLimit,
  type ProviderCatalog,
  providerCatalog,
} from "../shared/portal.ts";

const providerModel = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    upstream: z.string().min(1).max(200),
    reasoning: z.boolean().default(false),
    efforts: z.array(z.string()).default([]),
    imageInput: z.boolean().default(false),
    contextWindow: modelTokenLimit.optional(),
    maxOutputTokens: modelTokenLimit.optional(),
    inputUsdPerMillion: z.number().finite().min(0),
    outputUsdPerMillion: z.number().finite().min(0),
  })
  .strict();
const provider = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,99}$/),
    name: z.string().min(1).max(200),
    baseUrl: z.url(),
    apiFormat: modelApiFormat.default("openai"),
    auth: z.enum(["api_key", "oauth", "none"]),
    models: z.array(providerModel).min(1),
  })
  .strict();
const gatewayConfig = z
  .object({ providers: z.array(provider).min(1) })
  .strict();
export type GatewayConfig = z.infer<typeof gatewayConfig>;
export type ProviderConfig = GatewayConfig["providers"][number];
export type ProviderModel = ProviderConfig["models"][number];

export async function readGatewayConfig(
  env: NodeJS.ProcessEnv,
): Promise<GatewayConfig> {
  const path = env.WH_MODELS_FILE;
  if (!path) throw new Error("WH_MODELS_FILE is required in accounts mode.");
  const parsed = gatewayConfig.parse(JSON.parse(await readFile(path, "utf8")));
  const providerIds = parsed.providers.map(({ id }) => id);
  if (new Set(providerIds).size !== providerIds.length) {
    throw new Error("WH_MODELS_FILE contains duplicate provider IDs.");
  }
  const modelIds = parsed.providers.flatMap(({ id: providerId, models }) =>
    models.map(({ id }) => `${providerId}/${id}`),
  );
  if (new Set(modelIds).size !== modelIds.length) {
    throw new Error("WH_MODELS_FILE contains duplicate model IDs.");
  }
  return parsed;
}

export function publicModels(config: GatewayConfig): ModelCatalog {
  return modelCatalog.parse(
    config.providers.flatMap((provider) =>
      provider.models.map((model) => ({
        id: `${provider.id}/${model.id}`,
        apiFormat: provider.apiFormat,
        name: model.name ?? model.id,
        providerId: provider.id,
        upstream: model.upstream,
        reasoning: model.reasoning,
        efforts: model.efforts,
        imageInput: model.imageInput,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        inputUsdPerMillion: model.inputUsdPerMillion,
        outputUsdPerMillion: model.outputUsdPerMillion,
        custom: false,
      })),
    ),
  );
}

export function publicProviders(
  config: GatewayConfig,
  connected: ReadonlySet<string> = new Set(),
): ProviderCatalog {
  return providerCatalog.parse(
    config.providers.map(({ id, name, auth, baseUrl, apiFormat }) => ({
      id,
      name,
      auth,
      baseUrl,
      apiFormat,
      connected: auth === "none" || connected.has(id),
      custom: false,
    })),
  );
}

export function resolveModel(config: GatewayConfig, id: string) {
  const separator = id.indexOf("/");
  if (separator < 1) return;
  const provider = config.providers.find(
    ({ id: candidate }) => candidate === id.slice(0, separator),
  );
  const model = provider?.models.find(
    ({ id: candidate }) => candidate === id.slice(separator + 1),
  );
  return provider && model ? { provider, model } : undefined;
}

export interface ResolvedProvider {
  id: string;
  name: string;
  baseUrl: string;
  auth: "api_key" | "oauth" | "none";
  apiFormat: "openai" | "anthropic";
}

export interface ResolvedModel {
  id: string;
  name: string;
  upstream: string;
  reasoning: boolean;
  efforts: string[];
  imageInput: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
}

export interface CustomProviderDefinition extends ResolvedProvider {
  models: CustomModelInput[];
}
