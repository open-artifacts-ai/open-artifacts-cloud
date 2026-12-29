export declare function platformFlag(
  sdkKey: string,
  envName: "staging" | "prod",
  ctx: Pick<ExecutionContext, "waitUntil">,
  flagKey: string,
): Promise<boolean>;

export declare function platformSharing(
  sdkKey: string,
  envName: "staging" | "prod",
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean>;

export declare function platformPaidMultiWorkspace(
  sdkKey: string,
  envName: "staging" | "prod",
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean>;
