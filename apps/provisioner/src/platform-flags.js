// The public Worker's flag evaluator references its own full Env, test globals
// and node compatibility types. Use its runtime implementation unchanged.
import { runtimeFlags } from "@oa/server/src/flags/index.ts";
export async function platformSharing(sdkKey, envName, ctx) {
  if (envName !== "staging" && envName !== "prod") return false;
  const flags = await runtimeFlags(
    {
      APP_HOST:
        envName === "prod"
          ? "signup.open-artifacts.app"
          : "signup.open-artifacts-staging.app",
      INSTALL_ID: "platform",
      HOSTED: "1",
      QUONFIG_ENV: envName === "prod" ? "production" : "staging",
      QUONFIG_SDK_KEY: sdkKey,
      ENVIRONMENT: "production",
    },
    { id: "", role: "guest", email: "" },
    ctx,
    { allowStale: false },
  );
  return flags["sharing.cross_instance"] === true;
}
