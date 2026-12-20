# Two uploads for a new Durable Object class

Keep `assertDoClassesShipFirst` and the signed template checks enabled. This spike exercises Cloudflare on one fresh script in `oa-staging`. It changes no host mapping or install. It requires the existing staging runner environment, the pinned overlay and its frozen install. From the overlay root, run

```sh
pnpm --filter @oa/provision build
pnpm --filter @oa/dispatch exec node --experimental-strip-types scripts/wfp-rehearsal.ts --staging
```

Record the commit, script name and result on the proof page. The script uses Wrangler's remote dispatch binding and the existing staging account and token. It refuses to reuse a name. Cleanup checks that this run's script is gone. A killed process may leave the printed script name for staging cleanup. A proxy failure or a missing observation leaves the gate closed.

1. Create a baseline with Base at v1 and an old asset. Upload A adds Proof and its SQLite migration, with new asset bytes and no Proof binding. Check settings and the asset via dispatch.
2. Model a lost A response with a v1 journal. Require the existing impossible-tag probe to return HTTP 412 naming v2. Any other observation stops the rehearsal.
3. Upload B restores the binding with the same modules, no migrations, no asset token and `keep_assets: true`. Check the binding, invoke Proof, and read the exact asset uploaded in A. The fixture tolerates the unbound window. Application code must also tolerate it before rollout.

## Conditions for a production implementation

Compute the intersection of newly introduced and bound local classes across the entire signed migration range. Preserve old and external bindings, lock ownership, secret handling and resource identity. Keep single uploads for creates and unaffected upgrades. Before A persist the target release digest and phase under the existing install lock. Before B renew the lock, recheck the digest and live tag, and refuse an unknown tag or changed owner. On restart probe the live tag before retrying. An old tag permits A, a new one requires checking the bindings and finishing B. A lost B reply requires verification of settings and the served release. Record a completed upgrade only after verification. Never infer completion from the migration tag alone or roll back across a migration.

Prove existing classes still work, verify a release that skips an intermediate tag, and inject failures before A, between PUTs and after B. Require staging proof on the real provisioner before relaxing the guard. The separate setup path needs its own equivalent evidence.
