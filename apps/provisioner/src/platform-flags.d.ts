export declare function platformSharing(
  sdkKey: string,
  envName: "staging" | "prod",
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean>;
