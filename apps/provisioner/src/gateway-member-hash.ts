import { WorkerEntrypoint } from "cloudflare:workers";
import { deriveMemberHashKey, memberHash1 } from "@oa/provision/member-hash";
import type { ProvisionerEnv } from "./provisioner.js";

// Only mcp-gateway binds this entrypoint (cloud #849 / #867). Neither the HKDF
// root (OPTOUT_ROOT_KEY) nor its derived MEMBER_HASH_KEY leaves the
// provisioner. No session or identity decisions here, and not gated on the
// cross-instance sharing Quonfig flag.
export class GatewayMemberHash extends WorkerEntrypoint<ProvisionerEnv> {
  async hashEmail(address: string): Promise<string | null> {
    const e = this.env;
    if (
      (e.OA_ENV !== "staging" && e.OA_ENV !== "prod") ||
      e.MEMBER_INDEX !== "1" ||
      !e.OPTOUT_ROOT_KEY ||
      typeof address !== "string" ||
      address.length === 0 ||
      address.length > 320
    )
      return null;
    const key = await deriveMemberHashKey(e.OPTOUT_ROOT_KEY);
    return memberHash1(key, address);
  }
}
