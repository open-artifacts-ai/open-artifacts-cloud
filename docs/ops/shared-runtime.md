# Shared hosted runtime on staging

Tracks [cloud #910](https://github.com/open-artifacts-ai/open-artifacts-cloud/issues/910).
This is a release-owner runbook for staging. The App has no production target, route, public preview or production signup switch.

## Routing and storage

A plain install ID in HOSTS still selects the dedicated WfP script. The shared form is `shared:<id>`. The outer `paused:` and `closed:` prefixes stop traffic before either runtime. Dispatch validates the lookup against both the ID and the request host. The private App gateway returns a loopback Fetcher so the original request and the invocation's broker, billing, login and sharing capabilities reach the public runtime unchanged.

Migration 0023 gives old installs and in-flight signups the dedicated default. Staging selects shared only for new, unpinned, non-fixture admissions when `SHARED_NEW_SIGNUPS=1`. OIDC automation, test hooks and version-pinned creates keep using WfP. Retry and cap recovery use the recorded topology. A successful R4 response has HTTP 202, job status `done` and install state `active`. Pending jobs retain the existing polling flow.

The provisioner seals each App config with AES-GCM using a staging-specific HKDF context under the existing opt-out root, a fresh nonce and authenticated install ID. Preserve that root across releases. Rotating it requires rewrapping the configs first. Never export plaintext, decrypted cache contents or service-binding responses. A primary D1 lookup gates each request even on a cache hit. Only the private wake entrypoint allows paused objects to close, resume or erase. Normal traffic is denied during deletion. Maintenance takes up to eight eligible workspaces per scheduler tick. Dedicated fleet rollouts exclude shared installs.

A shared login change queues the owner-approved domains and join mode in `shared_workspaces.login_change`, tied to the system job ID. ManageInstall validates the change and commits `installs.vars` and the sealed config in one D1 batch. Queued or failed writes leave the previous settings live. The latest intent remains available for a publish retry until it is replaced or purged. If a legacy row disagrees with its sealed settings, dispatch fails closed. Private teardown can still use the authenticated config after checking the ID and both hosts.

## Local rehearsal

Use the repository overlay with a public release containing [open-artifacts #4831](https://github.com/open-artifacts-ai/open-artifacts/pull/4831), the pinned Node version and a frozen install. From the overlay root, run

```sh
out="$(mktemp -d)"
pnpm run test:prep
pnpm --filter @oa/provision build
pnpm --filter @oa/server build
pnpm --filter @oa/server exec wrangler deploy -c "$PWD/apps/provisioner/shared/wrangler.jsonc" --env staging --dry-run --outdir "$out/app"
for worker in dispatch provisioner scheduler
do
  pnpm --filter "@oa/$worker" exec wrangler deploy --env staging --dry-run --outdir "$out/$worker"
done
node apps/provisioner/shared/prove.mjs "$out/app/index.js" "$out/dispatch/index.js" "$out/provisioner/index.js" "$out/scheduler/worker.js"
```

This runs local workerd with temporary D1, KV, R2 and SQLite Durable Objects. It supplies test principals, Turnstile, billing, mail, token monitoring and two in-memory release versions. It measures both create requests, the first routed dashboard HTML and health responses, and the local version swap. Each workspace must report its own ID and the new version through dispatch. The check runs the scheduler tick, verifies daily maintenance and routed health for both installs, then checks settings refresh, suspension, stale KV, resume and scoped purge with stale settings. A third workspace cuts sessions before its first App request. It cannot measure Cloudflare propagation.

## Staging release

1. Use a tagged cloud overlay whose public pin contains the shared entrypoint. The normal first platform release applies 0023 and installs the private service entrypoints. Before the App exists the deploy wrapper omits the new bindings and switch. It stops on an ambiguous settings read. An older public pin stays on dedicated routing.
2. The release owner confirms that the staging-only R2 bucket `oa-s-shared-files` exists and the staging provisioner has its existing opt-out root. In the hosted staging deploy environment, run `bash scripts/ops/deploy-shared-app.sh staging --bootstrap` once. The wrapper checks the release version, deploys the private App and verifies the bucket, DB and wake bindings.
3. Run the normal staging platform release. It probes the App, prepares its bundle, enables the private bindings, and deploys the App once after platform promotion. The platform tag check verifies one App version serving 100% before the release is marked verified. The MCP gateway has its own staging release and uses these same entrypoints.
4. Create two standard test workspaces. Record R4-to-ready and first usable page times separately, including any KV propagation delay. Verify both tenant IDs via health, sign in, check MCP and billing, then suspend and resume one while the other stays available. Confirm that a dedicated test install still uses its own script. Compare the next single App deployment to both tenant health versions. Targets are under one second for signup and ten seconds for the upgrade. Record actual remote measurements before reporting these targets met.
5. For rollback, stop new shared admissions by setting the staging signup switch to `0` in the release config. Keep every service binding and the existing shared records. Roll back the App to a compatible, previously verified release through the staging release owner. Never rewrite a shared ID as a bare ID, remove a migration or fall back to another tenant's script on a lookup failure.
