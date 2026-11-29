import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayModelsConfig } from "../src/runner/gateway.ts";

test("gateway model config targets the gateway OpenAI API prefix", () => {
  assert.match(
    gatewayModelsConfig("http://gateway.internal:4320"),
    /baseUrl: "http:\/\/gateway\.internal:4320\/model-gateway\/v1"/,
  );
  assert.match(
    gatewayModelsConfig("http://gateway.internal:4320/operator/path"),
    /baseUrl: "http:\/\/gateway\.internal:4320\/model-gateway\/v1"/,
  );
});
