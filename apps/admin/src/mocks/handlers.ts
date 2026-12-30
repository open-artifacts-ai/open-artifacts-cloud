import {
  createProvisioningMock,
  type ProvisioningMockOptions,
} from "@oa/provisioning-contract/mocks";
import { wrapProvisioningMockWithOnboarding } from "./onboarding";

/**
 * The contract's MSW mock (C1), as an admin session on staging, extended with
 * cloud #1192 onboarding profile fixtures and filters. Fresh state per call;
 * `advanceJob` and `finishAllJobs` move jobs on (tests).
 */
export const createMock = (opts: ProvisioningMockOptions = {}) =>
  wrapProvisioningMockWithOnboarding(
    createProvisioningMock({ env: "staging", ...opts }),
  );
