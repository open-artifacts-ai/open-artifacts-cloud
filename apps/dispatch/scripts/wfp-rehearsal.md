# Two uploads for a new Durable Object class

Keep `assertDoClassesShipFirst` and the signed template checks enabled. This spike exercises Cloudflare on two fresh scripts in `oa-staging`. It changes no host mapping or install. It requires the existing staging runner environment, the pinned overlay and its frozen install. From the overlay root, run

```sh
pnpm --filter @oa/provision build
pnpm --filter @oa/dispatch exec node --experimental-strip-types scripts/wfp-rehearsal.ts --staging
```

Record the commit, script name and result on the proof page. The script uses Wrangler's remote dispatch binding and the existing staging account and token. It refuses to reuse a name. Cleanup checks that each script is gone. A killed process may leave the printed script name for staging cleanup. A proxy failure or a missing observation leaves the gate closed.

1. Bind Base at v1. Seed its SQLite row and a dummy secret binding. Read both through dispatch. Probe with the complete migration history and both bindings, including the unregistered class. Require HTTP 412 naming v1.
2. Upload A adds Proof and its SQLite migration, with new asset bytes and no Proof binding. Read the original SQLite row, sentinel and new asset. Keep the existing binding for Base in every upload.
3. For an uninterrupted upload, use `keep_assets: true` only for B immediately following a successful A for the same release digest. For a simulated restart, discard the response and repeat the full probe. Require a 412 naming v2. A tag alone cannot distinguish two releases with different assets. Reopen `cf.assetsUpload` for the target manifest on every recovery and use the fresh token on B.
4. Upload B restores the binding without migrations. Require a real SQLite query in Proof, the existing Base row, retained secret and expected asset. Only reads poll for propagation. Fail on missing evidence and preserve independent cleanup errors.

## Conditions for a production implementation

Compute the intersection of newly introduced and bound local classes across the entire signed migration range. Preserve old and external bindings, lock ownership, secret handling and resource identity. Keep single uploads for creates and unaffected upgrades. Before A persist the target release digest and phase under the existing install lock. Immediately after A succeeds set `out.reached` and persist `do_migration_tag` at the new tag, keeping the upgrade incomplete. Delete obsolete secrets only after B succeeds. Before B renew the lock, recheck the digest and live tag, and refuse an unknown tag or changed owner. On restart probe the live tag before retrying. An old tag permits A, a new one requires checking the bindings and finishing B. A lost B reply requires verification of settings and the served release. Record a completed upgrade only after verification. Never infer completion from the migration tag alone or roll back across a migration.

Prove existing classes still work, verify a release that skips an intermediate tag, and inject failures before A, between PUTs and after B. Require staging proof on the real provisioner before relaxing the guard. The separate setup path needs its own equivalent evidence.
