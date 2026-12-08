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
  reasoningEffort,
} from "../shared/portal.ts";

/** Resolve a provider endpoint while preserving any API prefix in baseUrl. */
export function providerUrl(baseUrl: string, path: string): URL {
  const url = new URL(baseUrl);
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = `${base.endsWith("/v1") ? base : `${base}/v1`}/${path}`;
  return url;
}

const providerModel = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    upstream: z.string().min(1).max(200),
    reasoning: z.boolean().default(false),
    efforts: z.array(reasoningEffort).max(16).default([]),
    imageInput: z.boolean().default(false),
    contextWindow: modelTokenLimit.optional(),
    maxOutputTokens: modelTokenLimit.optional(),
    inputUsdPerMillion: z.number().finite().min(0),
    outputUsdPerMillion: z.number().finite().min(0),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.efforts).size !== value.efforts.length)
      context.addIssue({
        code: "custom",
        path: ["efforts"],
        message: "Duplicate effort level",
      });
  });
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

export interface CustomProviderDefinition extends ResolvedProvider {
  models: CustomModelInput[];
}
