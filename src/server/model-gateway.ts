import Fastify from "fastify";
import { registerGateway } from "./gateway.ts";
import { readGatewayConfig } from "./model-config.ts";
import { ModelAccounts } from "./models.ts";
import { openPostgres } from "./postgres.ts";
import { secretBox } from "./secrets.ts";

const host = process.env.WH_MODEL_GATEWAY_HOST ?? "127.0.0.1";
const port = Number(process.env.WH_MODEL_GATEWAY_PORT ?? "4320");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("WH_MODEL_GATEWAY_PORT must be a valid TCP port.");
}
const secret = process.env.WH_GATEWAY_SECRET;
const credentialKey = process.env.WH_CREDENTIAL_KEY;
if (!secret || !credentialKey)
  throw new Error("WH_GATEWAY_SECRET and WH_CREDENTIAL_KEY are required.");
const gateway = await readGatewayConfig(process.env);
const models = new ModelAccounts(
  await openPostgres(process.env, ""),
  gateway,
  secret,
  secretBox(credentialKey),
);
await models.migrate();
const app = Fastify({
  bodyLimit: 12 * 1024 * 1024,
  forceCloseConnections: true,
});
registerGateway(app, models, gateway);
app.addHook("onClose", async () => models.close());
await app.listen({ host, port });
console.log(`Workspace model gateway listening at http://${host}:${port}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close());
}
