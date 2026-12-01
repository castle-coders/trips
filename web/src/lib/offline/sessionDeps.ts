import { account } from "../api";
import { deviceIdle, endDevice, enroll } from "../deviceSession";
import { INSTALLED } from "./env";
import type { SessionDeps } from "./session";

/**
 * The wiring of startSession and endSession. A plain module (no React) so a test can pin it and
 * the fast-refresh lint rule does not apply.
 */
export function sessionDeps(): SessionDeps {
  return {
    installed: INSTALLED,
    // The identity of the session in use: the device entrance first when this app has a device,
    // the Access entrance when it is refused or absent (TDD 10.3). It never enrolls.
    getMe: account.resolveIdentity,
    now: () => new Date(),
    device: { getAccessMe: account.getAccessMe, enroll, endDevice, deviceIdle },
  };
}
