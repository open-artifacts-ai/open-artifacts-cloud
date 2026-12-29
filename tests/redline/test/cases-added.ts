// Non-surfaces cases added to live/manifest.json after #1730's base.
// test/fixtures/main-cases.json and the recording in
// test/fixtures/run-42402998826.json freeze that base, never edited.
// live/surfaces.test.ts cases are derived directly from public's route policy
// table and surfaces, so they are never listed here or in live/manifest.json.
export const CASES_ADDED_SINCE_1730: readonly { file: string; name: string }[] =
  [
    // #1954 (cloud #202): the hosted bus's two cases on rl-busa and rl-busb
    // (their bus is on through STAGING_BUS_SLUGS, not the lift). Both gate
    // like any other case (promoted, cloud #202).
    {
      file: "live/bus.test.ts",
      name: "bus > rl-busa's machine token at rl-busb: /bus/connect is 401 unauthorized, never 101; 101 at rl-busa; rl-busb's machines and roster unchanged; its content host never upgrades it",
    },
    {
      file: "live/bus.test.ts",
      name: "bus > suspend rl-busb: its daemon socket closes within 30 s with 4403, reconnects at 10, 60 and 125 s get dispatch's paused answer and never 101, rl-busa's socket stays open; after the resume the same token connects, the pending mail is there and the hub is intact",
    },
    // cloud #990: WfP retired (SHARED_ONLY="1"); proves dedicated refusal and OIDC /mcp on shared rl-a.
    {
      file: "live/provisioning.test.ts",
      name: "provisioning > P54: SHARED_ONLY refuses dedicated creates and OIDC /mcp works on shared installs (tools/list, get_world, get_install, delete_install refusal, shared upgrade_install refusal)",
    },
    // #3847 (#1217): /mcp and /memory/mcp OAuth tokens do not cross endpoints.
    {
      file: "live/credentials.test.ts",
      name: "credentials > OAuth tokens do not cross between /mcp and /memory/mcp (401)",
    },
  ];

// The accepted-unproven entries added after #1730's base (main-cases.json holds
// the four before it). Declared by exact name, file and reason; never a
// loosening of the gate. Cloud #59 (https://github.com/open-artifacts-ai/open-artifacts-cloud/issues/59)
// removes both, and must close before sign-ups open.
export const ACCEPTED_UNPROVEN_ADDED_SINCE_1730: readonly {
  name: string;
  reason: string;
  file: string;
}[] = [
  {
    name: "provisioner > a replayed signup creates nothing new",
    reason:
      "REDLINE_STG_PROVISIONER is not configured (the provisioner is not deployed)",
    file: "provisioner.test.ts",
  },
  {
    name: "provisioner > a signup for a taken slug fails cleanly",
    reason:
      "REDLINE_STG_PROVISIONER is not configured (the provisioner is not deployed)",
    file: "provisioner.test.ts",
  },
  // #3847 (#1217): staging currently runs with Quonfig memory.enabled off on
  // every >= 0.400.0 target, so /memory/mcp and oauth-client fail closed with
  // 404 and the two cross-endpoint 401s cannot be exercised live yet. Remove
  // once at least one staging target enables memory.enabled.
  {
    name: "credentials > OAuth tokens do not cross between /mcp and /memory/mcp (401)",
    reason:
      "memory.enabled is off on every >= 0.400.0 target; /memory/mcp and oauth-client failed closed (404), cross-endpoint 401s unproven live (#3847)",
    file: "credentials.test.ts",
  },
];
