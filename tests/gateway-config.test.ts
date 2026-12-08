import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayModelsConfig } from "../src/runner/gateway.ts";

test("gateway model config targets the gateway OpenAI API prefix", () => {
  const config = gatewayModelsConfig("http://gateway.internal:4320");
  assert.match(
    config,
    /baseUrl: "http:\/\/gateway\.internal:4320\/model-gateway\/v1"/,
  );
  assert.match(
    gatewayModelsConfig("http://gateway.internal:4320/operator/path"),
    /baseUrl: "http:\/\/gateway\.internal:4320\/model-gateway\/v1"/,
  );
  assert.match(config, /apiKey: WH_MODEL_GATEWAY_KEY/);
  assert.match(config, /api: openai-completions/);
  assert.match(config, /^providers:\n {2}workspace-harness:/m);
});
