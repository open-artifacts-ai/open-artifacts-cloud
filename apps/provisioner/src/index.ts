import { type ConsumerEnv, handleSignup } from "./consumer.js";
import type { ManageEnv } from "./manage.js";
import type { RpcEnv } from "./rpc.js";
import type { WorkflowEnv } from "./workflow.js";

export { AdminObservability } from "./admin-observability.js";
export { GatewayMemberHash } from "./gateway-member-hash.js";
export { JobWait } from "./job-wait.js";
export { ManageInstall } from "./manage.js";
export { PlatformFlags } from "./platform-flags-rpc.js";
export { ProvisionerRpc } from "./rpc.js";
export { SharingEvidence } from "./sharing-evidence.js";
export {
  RedlineWakeConfig,
  TenantConfigService,
  WorkspaceWakeConfig,
} from "./tenant-config.js";
export { ProvisionInstall, SharedSignups } from "./workflow.js";

export interface Env extends ConsumerEnv, WorkflowEnv, ManageEnv, RpcEnv {}

// No fetch handler (design v7 2.1): the Worker has no routes.
export default {
  // max_batch_size is 1; each message still settles on its own.
  async queue(batch, env) {
    for (const msg of batch.messages) await handleSignup(msg, env);
  },
} satisfies ExportedHandler<Env, unknown>;
