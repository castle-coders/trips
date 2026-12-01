import { describe, expect, it } from "vitest";
import { ApiError, isConnectionChange, isStepUpNeeded } from "../src/lib/api";
import { STEP_UP_TEXT, errorText, isStepUpText } from "../src/lib/stepUp";

const stepUp = () => new ApiError("access_redirect", STEP_UP_TEXT);

describe("errorText", () => {
  it("returns the shared step-up text for a step-up refusal", () => {
    expect(isStepUpNeeded(stepUp())).toBe(true);
    expect(errorText(stepUp())).toBe(STEP_UP_TEXT);
    expect(errorText(stepUp(), () => "fallback")).toBe(STEP_UP_TEXT);
  });

  it("checks the step-up refusal before the connection change", () => {
    // The refusal is an access redirect too; it must not be read as a lost sign-in.
    const e = stepUp();
    expect(e.kind).toBe("access_redirect");
    expect(isConnectionChange(e)).toBe(false);
    expect(errorText(e, (x) => (isConnectionChange(x) ? "connection" : "other"))).toBe(STEP_UP_TEXT);
  });

  it("keeps the fallback for a connection change", () => {
    const redirect = new ApiError("access_redirect", "Sign in");
    expect(errorText(redirect, () => "fb")).toBe("fb");
    expect(errorText(new ApiError("network", "No connection"), () => "fb")).toBe("fb");
    expect(errorText(new ApiError("network", "No connection"))).toBe("No connection");
  });

  it("returns the message of any other error, or the fallback", () => {
    expect(errorText(new Error("Boom"))).toBe("Boom");
    expect(errorText(new ApiError("http", "Nope", 409))).toBe("Nope");
    expect(errorText(new Error("Boom"), () => "Could not save")).toBe("Could not save");
  });
});

describe("isStepUpText", () => {
  it("is true only for the step-up text", () => {
    expect(isStepUpText(STEP_UP_TEXT)).toBe(true);
    expect(isStepUpText("Sign in again")).toBe(false);
    expect(isStepUpText("")).toBe(false);
  });
});
