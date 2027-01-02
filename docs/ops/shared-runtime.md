# Shared hosted runtime

Tracks [cloud #910](https://github.com/open-artifacts-ai/open-artifacts-cloud/issues/910).
The private App Workers are `oa-s-shared-app` and `oa-p-shared-app`. Neither has a route, workers.dev address or public preview. Production starts dedicated and stays dedicated after bootstrap until a separate signup change ships.

## Signup policy

`SHARED_NEW_SIGNUPS` in the provisioning Worker applies only to new admissions after bootstrap. It leaves the existing signup and invitation gates in force.

| Value | Eligible shared creates |
| --- | --- |
| `"0"` (production), unset or unknown | None |
| `"admin"` | Admin sessions and admin tokens only |
| `"1"` (staging) | Standard creates including self-serve |

Version pins, test hooks and OIDC always use dedicated Workers. Retries and cap recovery keep the topology recorded at admission. No switch migrates existing installs.

## Routing and storage

A plain install ID in HOSTS still selects the dedicated WfP script. The shared form is `shared:<id>`. The outer `paused:` and `closed:` prefixes stop traffic before either runtime. Dispatch validates the lookup against both the ID and the request host. The private App gateway returns a loopback Fetcher so the original request and the invocation's broker, billing, login and sharing capabilities reach the public runtime unchanged.

Migration 0023 gives old installs and in-flight signups the dedicated default. A successful R4 response has HTTP 202, job status `done` and install state `active`. Pending jobs retain the existing polling flow.

The provisioner seals each App config with AES-GCM using an environment-specific HKDF context (`oa:shared-workspaces:staging:v1` or `oa:shared-workspaces:prod:v1`) under the existing opt-out root, a fresh nonce and authenticated install ID. Preserve that root across releases. Rotating it requires rewrapping the configs first. Never export plaintext, decrypted cache contents or service-binding responses. A primary D1 lookup gates each request even on a cache hit. Only the private wake entrypoint allows paused objects to close, resume or erase. Normal traffic is denied during deletion. Maintenance takes up to eight eligible workspaces per scheduler tick. Dedicated fleet rollouts exclude shared installs.

A shared login change queues the owner-approved domains and join mode in `shared_workspaces.login_change`, tied to the system job ID. ManageInstall validates the change and commits `installs.vars` and the sealed config in one D1 batch. Queued or failed writes leave the previous settings live. The latest intent remains available for a publish retry until it is replaced or purged. If a legacy row disagrees with its sealed settings, dispatch fails closed. Private teardown can still use the authenticated config after checking the ID and both hosts.

## Phase 4 workspace migration

Run one workspace at a time. Rehearse on staging first. Production migrations, reversals and resource cleanup require separate owner approval on an Open Artifacts Ask card.

1. Record the install ID, slug, topology, release, hosts and change ticket. Confirm active, serving, no test hooks, no other job or lease, and `OAUTH_STORE=d1` after any legacy backfill. Verify the App and signed release have the same schema and migration history. Require a release with platform DO snapshot RPCs on both sides. A 404 or 405 from the dedicated export requires an install upgrade. Keep deploys and maintenance changes out of this window. Confirm both routing gateways have the tenant lookup binding, the provisioner has SharedControl, registries, HOSTS and its existing sealing root, and the provisioning token has R2 object read/write on both buckets. The S3 client derives credentials in memory. Never log them.
2. Check workspace size in rehearsal. The RPC streams rows, but the public snapshot transaction still needs the complete logical database in memory. Allow space for staging tables on a dedicated target. Abort on schema, memory, object key or manifest errors. Keep the source online until the drain.
3. For a move to shared, warn users that the dedicated Worker's write-only keys must rotate. Browser users sign in again. Rotating `INSTALL_OPTOUT_KEY` means old `k1:*` share-email suppressions no longer match. Review suppressions before resuming mail. Rotating `CONTENT_SIGNING_KEY` changes the derived Ed25519 e-signing key and active key ID. Historical signatures remain verifiable with the migrated `signing_public_keys` records. Check the old and new public keys at `/.well-known/oa-signing.json` and refresh any pinned verification keys. Remove any saved workspace BYOK model key first (so only tombstone rows remain in `ai_byok_credentials`); a workspace with an active BYOK key fails with `byok_credentials_active` in the `job.refused` hosted audit record because `BYOK_ENCRYPTION_KEY` must rotate. Disconnect Directory Sync first. A connected workspace fails with `directory_sync_active` in the `job.refused` hosted audit record. Use `allowDirectoryReset: true` only with explicit consent to reconnect. The workflow attempts to revoke the Google grant before the drain, then clears encrypted directory state in the copy while preserving mismatch and retirement markers. Check the grant with Google if revocation failed. Reconnect even on rollback if the source disconnected. Promotion to dedicated reuses the shared session, content, opt-out, Directory, BYOK and broker keys (and refuses with `byok_rotation_active` if a BYOK key rotation is in progress).
4. Use the hosted `migrate_install_topology` tool with an OAuth token scoped to `installs:write` and include `id`, or send an admin session POST with CSRF protection to `/api/v1/installs/<id>/topology`. Use the exact slug, an 8–500 character reason and a unique request ID of 16–64 letters, digits, underscores or hyphens.

```json
{
  "target": "shared",
  "confirmSlug": "example-team",
  "reason": "Approved staging migration rehearsal",
  "requestId": "staging-example-team-001"
}
```

5. Save the job ID from the 202 response. Replay the identical request if the response is lost. Poll the job and install through completion. The existing `update` job carries `migrate_to_shared` or `migrate_to_dedicated` in its arguments because the platform constrains job kinds. Online R2 copy precedes a pause on all hosts. Each workflow step handles up to 50 object writes or 25 Durable Objects. The private import checks artifact runtime, user bus and document room state against the snapshot inventory. Multipart copies with changed ETags require matching SHA-256 content hashes. Expect temporary unavailability during drain, delta copy and checksum verification. The lifecycle gate rejects stale routes.
6. Confirm the new topology, serving mode and every host mapping after publication. Check routed health and workspace ID, a real artifact and attachment, PAT, bus machine, OAuth refresh and browser sign-in. Verify Directory Sync if applicable. Retain the job ID, UTC cutover time, `job.done` row count, snapshot SHA-256, object count, byte count and manifest SHA-256 from `hosted_audit`. Check `admin_audit` for admissions, replays and refusals.

### Failure and seven-day rollback

Before commit, the workflow restores source routes and serving mode. Confirm both before retrying with a fresh request ID. Partial copies stay offline for reconciliation. If a committed job is still paused, check the workflow's `publish_topology` retries and bindings. Recover publication for the committed topology before any new move. Never bypass the lifecycle gate or manually repoint HOSTS to an old copy.

Leave the original dedicated script, D1 and R2 untouched for **at least seven days** after moving to shared. There is no timed deletion. To roll back, submit the same procedure with `target` set to `dedicated`, a new reason and request ID. This explicitly reuses the reserved dedicated resources and copies back the current data, including writes since cutover. Verify the new job and all hosts again. A promotion leaves the shared database and files intact for soak. Reversing a promotion uses `target` set to `shared` and the same key rotation and Directory precautions. A later explicit purge removes both copies, including the sealed identity, tracked objects and shared file prefix, regardless of which topology currently serves. Keep purge out of the rollback window.

## Local rehearsal

Use the repository overlay with a public release containing [open-artifacts #4831](https://github.com/open-artifacts-ai/open-artifacts/pull/4831), the pinned Node version and a frozen install. From the overlay root, run

```sh
out="$(mktemp -d)"
pnpm run test:prep
pnpm --filter @oa/provision build
pnpm --filter @oa/admin build
pnpm --filter @oa/server build
for target in staging prod
do
  dir="$out/$target"
  pnpm --filter @oa/server exec wrangler deploy -c "$PWD/apps/provisioner/shared/wrangler.jsonc" --env "$target" --dry-run --outdir "$dir/app"
  for worker in dispatch provisioner scheduler provisioning mcp-gateway
  do
    pnpm --filter "@oa/$worker" exec wrangler deploy --env "$target" --dry-run --outdir "$dir/$worker"
  done
  node apps/provisioner/shared/prove.mjs "$dir/app/index.js" "$dir/dispatch/index.js" "$dir/provisioner/index.js" "$dir/scheduler/worker.js" "$target"
done
```

The rehearsal sets the signup switch to `"1"` in memory for both targets. It runs local workerd with temporary D1, KV, R2 and SQLite Durable Objects. It supplies test principals, Turnstile, billing, mail, token monitoring and two in-memory release versions. It measures both create requests, the first routed dashboard HTML and health responses, and the local version swap. Each workspace must report its own ID and the new version through dispatch. The check runs the scheduler tick, verifies daily maintenance and routed health for both installs, then checks settings refresh, suspension, stale KV, resume and scoped purge with stale settings. A third workspace cuts sessions before its first App request. The migration fixture moves a dedicated workspace to shared and back, verifies snapshots and R2 metadata, writes on shared and checks routed health and MCP authentication with the original PAT and machine token after both moves. Local adapters stand in for remote D1 REST, S3, script upload and the pending public DO snapshot methods. The proof uses real tracked DO storage and checks erasure after promotion. Repeat against the companion release before merging. This cannot measure Cloudflare propagation.

### Isolated interactive fixtures on staging

After the overlay builds above, run these dry runs from the overlay root. The rehearsal uses a local service binding from dispatch to the staging-only Worker. It neither needs nor changes the staging admission switch.

```sh
dir="$(mktemp -d)"
pnpm --filter @oa/server exec wrangler deploy -c "$PWD/apps/provisioner/shared/wrangler.redline.jsonc" --env staging --dry-run --outdir "$dir/app"
pnpm --filter @oa/dispatch exec wrangler deploy --env staging --dry-run --outdir "$dir/dispatch"
node apps/provisioner/shared/prove-redline.mjs "$dir/app/redline.js" "$dir/dispatch/index.js"
```

Local workerd runs both bundles. The simulated directory keeps giving dispatch the same active fixture. Only the isolated Worker's lookup sees changes. Health must identify the expected install, release and test hooks. A different release, a pause and a replaced generation must each return 503. An expired lease must return 404. Restoring the matching release or renewing the lease must restore health. Any call to the ordinary shared gateway fails the proof.

Before enabling [interactive admission](hosted.md), Runtime still needs to check the deployed service bindings and rehearse a signed create, release change, rollback and cleanup on staging. The local check varies the fixture's recorded version. It does not deploy another release, validate OIDC or call a model.

## Release checks and recovery

Both hosted environments have completed bootstrap. A release requires a public pin with the shared entrypoint and a positive settings read for the existing App. A 404, including Cloudflare error 10007, stops the release. Preserve the bindings and investigate the missing Worker. Only the separate bootstrap workflows can create it.

1. Roll out the compatible inventory reader first. It accepts a wholly legacy listing during the transition. A listing marked `topologyVersion: 1` or containing topology data requires a known topology for each install with hosts. The writer validates both HOSTS keys against the current install. A retained dedicated script cannot prove shared routing.
2. Before changing triggers, deploy the compatible verifier to staging provisioning and both inventory Workers using the previous `workflow_dispatch` trigger. Keep that trigger available. To rehearse without any release writes, dispatch `release.yml` on main with `rehearse_caller=true` and `drill=true`. The real red-line job identity reads staging `/v1/me` and `/health`. Repeat with `rehearse_caller=true` and `drill=false` to include production inventory's read-only `/health`. A 401, a plain 404 or a reader that has yet to advertise the candidate event blocks cutover. A legacy reader can prove only the signed event it actually accepted.
3. Check `worker-versions.txt` in the environment's release artifact. Compare `scheduler`, the platform target, with `shared-app` and each other Worker. The release marks the fleet verified and wakes it only after every Worker reports one version serving 100% on the target tag.
4. If the scheduler and App differ, repair forward at the same approved tag. Keep the fleet unverified until the read-back passes. Preserve production data and Durable Objects. Production refuses an older scheduler or App target, a missing migration path and an automatic rollback across migration tags. A shared canary can verify an entirely shared fleet. A mixed fleet still needs a dedicated canary for dedicated upgrades.

## Staging release

1. Use a tagged cloud overlay with migration 0023 and the private service entrypoints.
2. Confirm that the staging-only R2 bucket `oa-s-shared-files` exists and the staging provisioner has its existing opt-out root. The one-time staging bootstrap uses `hosted-staging-shared-app-bootstrap.yml`.
3. Run the normal staging platform release. It probes the App, prepares its bundle, enables the private bindings, and deploys the App once after platform promotion. The platform tag check verifies one App version serving 100% before the release is marked verified. The MCP gateway has its own staging release and uses these same entrypoints.
4. Create two standard test workspaces. Record R4-to-ready and first usable page times separately, including any KV propagation delay. Verify both tenant IDs via health, sign in, check MCP and billing, then suspend and resume one while the other stays available. Confirm that a dedicated test install still uses its own script. Compare the next single App deployment to both tenant health versions. Targets are under one second for signup and ten seconds for the upgrade. Record actual remote measurements before reporting these targets met.
5. For rollback, stop new shared admissions by setting the staging signup switch to `0` in the release config. Keep every service binding and the existing shared records. Roll back the App to a compatible, previously verified release through the staging release owner. Never rewrite a shared ID as a bare ID, remove a migration or fall back to another tenant's script on a lookup failure.

## Production bootstrap

1. This one-time procedure is separate from regular releases. Start with shared admissions off and the private service entrypoints in place. Never use bootstrap to recover a missing Worker during a release.
2. Obtain explicit owner approval on an Open Artifacts Ask card for the production bootstrap. Confirm the private `oa-p-shared-files` bucket exists, migration 0023 is applied and `oa-p-provisioner` exports `WorkspaceWakeConfig`. Include any required resource or secret setup in the approval.
3. Dispatch `hosted-prod-shared-app-bootstrap.yml` from `main` with the approved stable tag and confirmation `bootstrap prod shared-app`. The gate requires green staging red-line and CI for that tag. Only the exact-tag job uses `hosted-prod-deploy`. It checks token identity and verifies the deployed App's bucket, wake service and workspace database.
4. Run the approved platform release. A positive probe enables the private bindings and the provisioner's sealing root. Preserve the root across releases. The provisioner calls `SharedControl` on `oa-p-scheduler`, which checks lifecycle state and passes broker gates to `SharedTasks` on the App. Confirm the App serves the release tag at 100%, the separately released MCP gateway has the production bindings and `SHARED_NEW_SIGNUPS` is still `"0"`.
5. Use a separate approved configuration PR for `"admin"` and verify a canary workspace through signup, login, MCP, billing, maintenance, suspend and resume. Check that ordinary signups and old installs remain dedicated. Opening standard signups requires another approved PR for `"1"`. To stop new shared admissions, revert to `"0"` and keep the App, bindings, root and existing data intact.

## Semantic recall (cloud #744)

Both shared Apps (`oa-s-shared-app` and `oa-p-shared-app`) bind Workers AI (`AI`) and their environment's shared Vectorize index (`oa-s-shared-recall` / `oa-p-shared-recall`, `RECALL_INDEX`, 256 dimensions, `cosine` metric). Before any vector is written, each index must hold all seven metadata indexes required by `RECALL_METADATA_INDEXES` and `tenantIndex`: `u` (string), `a` (string), `t` (number), `s` (string), `fa` (string), `ga` (string), and `installId` (string).

`deploy-shared-app.sh` enforces three release guards:
- **Pin gate (P0-1):** whenever `apps/provisioner/shared/wrangler.jsonc` configures `AI` / `RECALL_INDEX` for the target environment, `--prepare`, `--dry-run`, `--bootstrap` and `--release` refuse any public pin that lacks `SEMANTIC_RECALL_FLAG`, `recallEnabled`, `RECALL_DAILY_LIMIT` (`apps/server/src/services/user-word-recall.ts`) or `purgeTenantRecall` / `reconcileTenantRecall` (`apps/server/src/multitenant/index.ts`). Half-bound or cross-environment recall configs are rejected.
- **Post-deploy binding read-back (P1-5):** pre-deploy `--probe` stays compatible with existing workers, while post-deploy `--release` and `--bootstrap` verify both `AI` and `RECALL_INDEX` (`oa-<env>-shared-recall`) when configured, and reject any unexpected `AI` or `RECALL_INDEX` binding when not configured.
- **Index verification (P1-5):** `bash scripts/ops/deploy-shared-app.sh <env> --verify-index` verifies the live Vectorize index dimensions (`256`), metric (`cosine`), and all seven metadata indexes and types (`u`, `a`, `s`, `fa`, `ga`, `installId` as `String`; `t` as `Number`).

`SharedTasks.purge(id)` fences and drains recall vectors via `purgeTenantRecall` before erasing tracked Durable Objects, R2 files, or `WorkspaceDbDO` SQL (and fails closed if `RECALL_INDEX` is bound without `purgeTenantRecall`), with `ManageInstall` spacing resumable passes while Vectorize deletions settle. `SharedTasks.reconcileRecall(id, physicalIds)` exposes bounded pre-ledger orphan reconciliation on the scheduler-only entrypoint.

Rollout in production is gated per-install by the Quonfig flag `memory.semantic_recall` (default `false`); installs where the flag is off make zero AI or Vectorize calls.

### Staging-only semantic Library search benchmark (open-artifacts #5706)

The isolated staging Worker (`oa-s-redline-app`, `apps/provisioner/shared/wrangler.redline.jsonc`) additionally binds `LIBRARY_BENCH_INDEX` to the staging-only 384-d cosine Vectorize index `oa-s-library-bench-bge-384` (metadata indexes `s` and `installId`) for the 4-path benchmark hook (`POST /__test/library-search-bench`). `@oa/server`'s `withTenantEnv` scopes `LIBRARY_BENCH_INDEX` per workspace via `tenantIndex(base.LIBRARY_BENCH_INDEX, installId)`. Ordinary shared Apps (`oa-s-shared-app` and `oa-p-shared-app`, where `__OA_TEST_HOOKS_ALLOWED__` is `"false"`) never bind `LIBRARY_BENCH_INDEX`; `deploy-shared-app.sh` and `prodClean` reject `LIBRARY_BENCH_INDEX` on production Workers.

## AI Gateway routing (cloud #1044)

Both shared Apps bind `AI_GATEWAY_ID` as a `plain_text` var in `apps/provisioner/shared/wrangler.jsonc`: `oa-staging` on `oa-s-shared-app` and `oa-prod` on `oa-p-shared-app`. Requests made through the Worker `AI` binding (`env.AI.run(..., { gateway: { id } })` and `env.AI.gateway(id).run(...)`) are pre-authenticated within the Cloudflare account, so no `cf-aig-authorization` header or `CF_AIG_TOKEN` secret is required even when gateway authentication is enabled (`authentication: true`). `deploy-shared-app.sh` rejects cross-environment `AI_GATEWAY_ID` values before build/deploy and verifies the exact `plain_text` binding on post-deploy `--release` and `--bootstrap` read-back (while keeping pre-deploy `--probe` compatible with existing Workers).

The isolated staging Worker (`oa-s-redline-app`, `apps/provisioner/shared/wrangler.redline.jsonc`) also binds `AI_GATEWAY_ID = "oa-staging"` as a staging-only `plain_text` var (never `"oa-prod"` or an `env.prod` block) so `t-*` and `rl-n-*` staging test installs can run live multi-model AI Gateway smoke proofs through the pre-authenticated Worker `AI` binding (`cloud #1044` / `open-artifacts #6142`). `deploy-redline-app.sh` and `verify-redline.sh` require `vars == { AI_GATEWAY_ID: "oa-staging" }` in local config, allow pre-rollout omission or exact `plain_text: "oa-staging"` during `--probe` / `--before`, and strictly require `plain_text: "oa-staging"` (with zero other `plain_text` or `secret_text` bindings) on post-deploy `verify-redline.sh --after`.

## Workspace BYOK encryption key rollout (open-artifacts #5711)

New shared workspaces mint a per-workspace 48-byte `BYOK_ENCRYPTION_KEY` in their sealed config at creation. Pre-BYOK shared workspaces retain their existing sealed config on ordinary lookup and scheduled maintenance (which only updates `installs.version`).

Keep the `ai.byok` Quonfig flag **off** until existing shared and dedicated tenants are provisioned with `BYOK_ENCRYPTION_KEY`. Backfill stays strictly on the internal operator path (`hosted-backfill.yml` -> `oa:hosted backfill-byok-key` -> `ManageInstall` `backfill_byok_key` on apply for shared installs, lease-fenced `secretPut` for dedicated installs), with zero external HTTP routes or hosted MCP tools.

- `--dry-run` makes no install, secret, sealed-config, lease, job, or per-install audit writes (zero `jobs` rows, zero `workflowCreateInstance` calls, zero per-install `hosted_audit` rows; it records only the CLI's own `cli.backfill-byok-key.start` and `.done` command audit rows). For active shared workspaces, `--dry-run` inspects `PLATFORM_DB` (`shared_workspaces`, active `jobs`, and prior apply `vars.done` `backfill_byok_key` receipts) and counts unverified shared workspaces as `pending_check` because sealed configs are encrypted under `oa-*-provisioner`'s private root.
- On apply (`dry_run: false`), `ManageInstall` runs `backfillSharedByokKey` (strictly restricted to `actor_kind = 'system'`, `actor_key = 'system:hosted-backfill'`, `token_id IS NULL` for system runs):
  - If `BYOK_ENCRYPTION_KEY` is already present in sealed config, it returns `already_present` without rewriting D1, sealed config, or KV (the existing key remains stable on repeat runs).
  - If `BYOK_ENCRYPTION_KEY` is absent, it queries `WorkspaceDbDO.hasActiveByokCredentials` via `SharedControl` and refuses fail-closed (`byok_key_missing_with_active_credentials`) if any non-tombstoned row or non-null `key_ciphertext` exists in `ai_byok_credentials`.
  - Missing-table, empty-table, and tombstone-only (`tombstone = 1 AND key_ciphertext IS NULL`) workspaces mint a fresh key and commit `shared_workspaces.sealed` and `installs.row_version` atomically without altering login, OAuth, tier, custom-domain settings, `HOSTS` KV, or broker registries (so paused workspaces stay paused).
- The same active-credential guard also protects legacy shared settings refreshes (`refreshShared`), shared-to-dedicated promotions (`migrate_to_dedicated`, pre-flight and post-drain snapshot), and dedicated Worker upgrades, var updates, and rollbacks.

### Operator rollout (`hosted-backfill`, `op: byok-key`)

Run by hand from `main` via **Actions > `hosted-backfill` > Run workflow** (`op: byok-key`, `dry_run` defaults to `true`; run logs are public and print aggregate counts only — `dry_run`, `scanned`, `already_present`, `would_backfill`, `pending_check`, `backfilled`, `busy`, `refused_active_credentials`, `failed`, `failed_total` — never install IDs, slugs, keys, or raw provider errors):

1. **Staging dry-run:** dispatch `hosted-backfill` with `op: byok-key`, `env: staging`, `dry_run: true`. Confirm `failed_total == 0` and review `would_backfill` / `pending_check` / `already_present`.
2. **Staging apply:** dispatch `hosted-backfill` with `op: byok-key`, `env: staging`, `dry_run: false`. Re-run staging dry-run and confirm `would_backfill == 0`, `pending_check == 0`, and `failed_total == 0`.
3. **Production dry-run:** dispatch `hosted-backfill` with `op: byok-key`, `env: prod`, `dry_run: true`. Confirm `failed_total == 0` and attach the aggregate counts to an Open Artifacts Ask card for owner approval.
4. **Production apply (after Ask card approval):** dispatch `hosted-backfill` with `op: byok-key`, `env: prod`, `dry_run: false`, `confirm: "write prod"`. Re-run prod dry-run to confirm `would_backfill == 0`, `pending_check == 0`, and `failed_total == 0` before enabling `ai.byok` on production.

## Workers for Platforms retirement (cloud #990)

Retiring Workers for Platforms (`dispatch_namespaces`) uses a strict two-step rollout enforced by `scripts/ops/deploy-hosted-platform.sh` because `scripts/ops/deploy-env.sh` promotes `provisioner` before `provisioning` (and rolls back `provisioning` before `provisioner`):

1. **Step 2a (`SHARED_ONLY="1"` live first):** `apps/provisioning/wrangler.jsonc` sets `SHARED_ONLY: "1"` in both `staging` and `prod`, refusing dedicated creates, dedicated lifecycle writes, and topology migrations to `dedicated` before admission (`409 invalid_state`, `"Dedicated hosting is disabled"`). `dispatcher_pre` in `scripts/ops/deploy-hosted-platform.sh` requires live `oa-<p>-provisioning` to already serve `SHARED_ONLY="1"` (in addition to `SHARED_RUNTIME_STAGE=1` and committed `SHARED_ONLY="1"`) before any Worker may drop `dispatch_namespaces`.
2. **Step 2b (drop bindings after Step 2a is live in staging and prod):** remove `dispatch_namespaces` from `apps/{dispatch,mcp-gateway,provisioner,scheduler}/wrangler.jsonc`, set `DISPATCH_NAMESPACE_RETIRED: "1"` on `apps/provisioner/wrangler.jsonc` (so `purgeRetained` skips WfP script deletion cleanly while still deleting retained D1 databases, OAuth KV namespaces, and R2 buckets), and omit `dispatch_namespace` from `.github/hosted/{staging,prod}.json`.

All `topology` D1/KV columns and optional `Env.DISPATCHER?: DispatchNamespace` fail-closed code paths remain intact and additive so re-enabling dedicated WfP in the future is a pure configuration change.
