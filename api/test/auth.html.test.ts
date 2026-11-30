// The Worker's server-rendered pages for invites and account linking (routes/auth.ts htmlPage).
// They show user-written text (trip and user names, emails), so every value must be escaped, and
// the pages carry a policy that runs no script. The invite page is also where a signed-out invitee
// signs in when `/invite/*` is public (web: inviteSignInPath, PWA_TDD 10.4), so it must be safe to
// send anyone there.
import { describe, expect, it } from "vitest";
import { anonymous, asUser, seedTrip, seedUser } from "./helpers";

const SCRIPT = `<script>alert("trip")</script>`;
const IMG = `<img src=x onerror="alert('user')">`;

function expectSafeHeaders(res: Response) {
  const csp = res.headers.get("Content-Security-Policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("script-src");
  // Chrome applies form-action to the redirect after a submit; Access may answer a POST that way.
  expect(csp).not.toContain("form-action");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Type")).toContain("text/html");
}

async function inviteFor(ownerName: string, tripName: string) {
  const owner = await seedUser(`owner-${crypto.randomUUID()}@example.test`, "editor", { name: ownerName });
  const { trip } = await seedTrip(owner.id, { name: tripName });
  const res = await asUser(owner.email).post(`/api/trips/${trip.id}/invites`, { name: "Newcomer" });
  expect(res.status).toBeLessThan(300);
  const invite = (await res.json()) as { token: string };
  return { owner, trip, token: invite.token };
}

describe("invite page (GET /api/auth/invite/:token, HTML)", () => {
  it("escapes the trip and inviter names and runs no script", async () => {
    const { token } = await inviteFor(IMG, SCRIPT);
    const res = await anonymous().get(`/api/auth/invite/${token}`, { headers: { Accept: "text/html" } });
    expect(res.status).toBe(200);
    expectSafeHeaders(res);
    const html = await res.text();
    expect(html).toContain("&lt;script&gt;alert(&quot;trip&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(&#39;user&#39;)&quot;&gt;");
    expect(html).not.toContain(SCRIPT);
    expect(html).not.toContain(IMG);
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain(`action="/api/auth/invite/${token}/accept"`);
  });

  it("still answers JSON to the app", async () => {
    const { token } = await inviteFor("Olive", "Lisbon");
    const res = await anonymous().get(`/api/auth/invite/${token}`, { headers: { Accept: "application/json" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tripName: "Lisbon", inviterName: "Olive" });
  });

  it("an unknown token gets an escaped error page with the same headers", async () => {
    const res = await anonymous().get(`/api/auth/invite/${encodeURIComponent(SCRIPT)}`, { headers: { Accept: "text/html" } });
    expect(res.status).toBe(404);
    expectSafeHeaders(res);
    expect(await res.text()).not.toMatch(/<script/i);
  });
});

describe("invite accepted page (POST /api/auth/invite/:token/accept, form)", () => {
  it("escapes the trip name and returns to the app without a script", async () => {
    const { token } = await inviteFor("Olive", SCRIPT);
    const res = await asUser(`invitee-${crypto.randomUUID()}@example.test`)(`/api/auth/invite/${token}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html" },
      body: "",
    });
    expect(res.status).toBe(200);
    expectSafeHeaders(res);
    const html = await res.text();
    expect(html).toContain("Welcome to &lt;script&gt;");
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain(`<meta http-equiv="refresh" content="2;url=/">`);
  });
});

describe("account link page (GET /api/auth/link/:token, HTML)", () => {
  it("escapes the destination account's name and the emails", async () => {
    const dest = await seedUser(`dest-${crypto.randomUUID()}@example.test`, "viewer", { name: IMG });
    const tokenRes = await asUser(dest.email).post("/api/auth/me/link-token");
    expect(tokenRes.status).toBeLessThan(300);
    const { token } = (await tokenRes.json()) as { token: string };
    const res = await asUser(`other-${crypto.randomUUID()}@example.test`).get(`/api/auth/link/${token}`, {
      headers: { Accept: "text/html" },
    });
    expect(res.status).toBe(200);
    expectSafeHeaders(res);
    const html = await res.text();
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(&#39;user&#39;)&quot;&gt;");
    expect(html).not.toContain(IMG);
    expect(html).not.toMatch(/<script/i);
  });
});
