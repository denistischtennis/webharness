import { stateDir } from "../shared/config.ts";
import { usernameInput } from "../shared/portal.ts";
import { openAccounts } from "./accounts.ts";
import { readGatewayConfig } from "./model-config.ts";
import { ModelAccounts } from "./models.ts";
import { openPostgres } from "./postgres.ts";
import { secretBox } from "./secrets.ts";

const username = usernameInput.safeParse(process.argv[2]);
if (!username.success || process.argv.length !== 3) {
  console.error("Usage: pnpm accounts:bootstrap <admin-username>");
  process.exit(2);
}
const accounts = await openAccounts();
const gateway = await readGatewayConfig(process.env);
const secret = process.env.WH_GATEWAY_SECRET;
const credentialKey = process.env.WH_CREDENTIAL_KEY;
if (!secret || !credentialKey)
  throw new Error("WH_GATEWAY_SECRET and WH_CREDENTIAL_KEY are required.");
const models = new ModelAccounts(
  await openPostgres(process.env, `${stateDir}/models.pgdata`),
  gateway,
  secret,
  secretBox(credentialKey),
);
await models.migrate();
try {
  const invitation = accounts.invite("local-operator", username.data, "admin");
  if (!invitation) {
    console.error("An administrator or account with this username exists.");
    process.exitCode = 1;
  } else {
    console.log(
      `Administrator invitation (expires ${invitation.expiresAt}):\n${invitation.code}`,
    );
  }
} finally {
  accounts.close();
  await models.close();
}
