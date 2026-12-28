// Service-only staging Worker. No ordinary gateway export. Never accept
// tenant configuration from a request, or use a caller's copy after revoke.
import { WorkerEntrypoint } from "cloudflare:workers";
import { VERSION } from "@oa/server/src/version.gen.ts";
import {
  registeredSlug,
  runWorkspaceSlug,
  runWorkspaceSpec,
} from "../../../scripts/ci/cloud-fixture-manifest.ts";
import { SharedApp } from "./index.mjs";

export {
  ArtifactRuntime,
  AssistantAgent,
  BusHub,
  DirectorySync,
  DocRoom,
  default,
  SharedScheduled,
  SharedTasks,
  StreamHub,
  UserPresence,
  WorkspaceDbDO,
} from "./index.mjs";

export class RedlineGateway extends WorkerEntrypoint {
  async forTenant(props) {
    const id = props?.TENANT?.installId;
    if (!/^i[a-z0-9]{11}$/.test(id))
      throw new Error("invalid red-line workspace");
    const result = await this.env.TENANT_CONFIG.fetch(
      `https://config.internal/workspaces/${id}`,
      { redirect: "manual" },
    );
    if (!result.ok) throw new Error("unavailable red-line workspace");
    const tenant = await result.json();
    const v = tenant.vars;
    const run = v?.REDLINE_ATTEMPT;
    const role = v?.REDLINE_ROLE;
    const registered = v?.REDLINE_SIGNUP !== undefined;
    const slug = registered ? registeredSlug(v) : runWorkspaceSlug(role, run);
    const policy = registered ? null : runWorkspaceSpec(role);
    if (
      tenant.installId !== id ||
      tenant.serving !== true ||
      ((!registered || !role) && v.REDLINE_VERSION !== VERSION.split("+")[0]) ||
      props.TENANT.vars?.REDLINE_SIGNUP !== v.REDLINE_SIGNUP ||
      props.TENANT.vars?.REDLINE_GENERATION !== v.REDLINE_GENERATION ||
      v.APP_HOST !== slug + ".open-artifacts-staging.app" ||
      v.CONTENT_HOST !== slug + ".open-artifacts-staging.page" ||
      v.SITE_HOSTS ||
      v.TEST_HOOKS !== "1" ||
      !v.TEST_HOOK_KEY ||
      v.TEST_HOOK_KEY.length < 32 ||
      (policy &&
        (v.TEST_DOMAIN !== policy.testDomain || v.TIER !== policy.tier)) ||
      props.TENANT.vars?.REDLINE_ATTEMPT !== run ||
      props.TENANT.vars?.REDLINE_ROLE !== role
    )
      throw new Error("red-line identity changed");
    return this.ctx.exports.RedlineApp({ props: { ...props, TENANT: tenant } });
  }
}

export class RedlineApp extends SharedApp {
  fetch(request) {
    const t = this.ctx.props.TENANT;
    const { hostname, protocol } = new URL(request.url);
    if (
      protocol !== "https:" ||
      (hostname !== t.vars.APP_HOST && hostname !== t.vars.CONTENT_HOST) ||
      !Number.isSafeInteger(t.expiresAt) ||
      t.expiresAt <= Date.now()
    )
      return new Response(null, { status: 404 });
    return super.fetch(request);
  }
}
