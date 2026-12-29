import { WorkerEntrypoint } from "cloudflare:workers";
import { platformPaidMultiWorkspace } from "./platform-flags.js";
import type { ProvisionerEnv } from "./provisioner.js";

// Read-only Quonfig platform flag RPC bound by oa-<p>-provisioning (cloud #1175).
// Fails closed (false) on any missing key, unknown env, non-true value, or error.
export class PlatformFlags extends WorkerEntrypoint<ProvisionerEnv> {
  async paidMultiWorkspace(): Promise<boolean> {
    const e = this.env;
    if ((e.OA_ENV !== "staging" && e.OA_ENV !== "prod") || !e.QUONFIG_SDK_KEY)
      return false;
    try {
      return (
        (await platformPaidMultiWorkspace(
          e.QUONFIG_SDK_KEY,
          e.OA_ENV,
          this.ctx,
        )) === true
      );
    } catch {
      return false;
    }
  }
}
