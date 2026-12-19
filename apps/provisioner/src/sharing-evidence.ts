import { WorkerEntrypoint } from "cloudflare:workers";
import { deriveMemberHashKey, memberHash1 } from "@oa/provision/member-hash";
import { platformSharing } from "./platform-flags.js";
import type { ProvisionerEnv } from "./provisioner.js";

// Only provisioning binds this entrypoint. Neither the HKDF root nor its
// derived key leaves the provisioner. No session or identity decisions here.
export class SharingEvidence extends WorkerEntrypoint<ProvisionerEnv> {
  async hashes(addresses: string[]): Promise<string[] | null> {
    const e = this.env;
    if (
      (e.OA_ENV !== "staging" && e.OA_ENV !== "prod") ||
      e.MEMBER_INDEX !== "1" ||
      !e.OPTOUT_ROOT_KEY ||
      !e.QUONFIG_SDK_KEY ||
      !Array.isArray(addresses) ||
      addresses.length > 25 ||
      addresses.some((a) => typeof a !== "string" || a.length > 320)
    )
      return null;
    if (!(await platformSharing(e.QUONFIG_SDK_KEY, e.OA_ENV, this.ctx)))
      return null;
    const key = await deriveMemberHashKey(e.OPTOUT_ROOT_KEY);
    return Promise.all(addresses.map((a) => memberHash1(key, a)));
  }
}
