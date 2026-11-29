// GET /auth/login and safeNext (DEVICE_SESSION_TDD 4.2 and 12).
// The route is the sign-in bounce: Cloudflare Access challenges the request, then the handler
// sends the browser back into the app. It must never send it to another origin or into the API.
// All hosts here are fake (.test). Requests use redirect: "manual" so the 302 itself is observed.
import { describe, expect, it } from "vitest";
import { safeNext } from "../src/routes/auth";
import { anonymous, TEST_ORIGIN } from "./helpers";

const MAX = 512;
const pathOfLength = (n: number) => "/" + "a".repeat(n - 1);

/** GET the login route with a raw (already encoded) query string, without following the 302. */
function login(rawQuery = "", prefix = "/api") {
  return anonymous().get(`${prefix}/auth/login${rawQuery}`, { redirect: "manual" });
}
const withNext = (next: string) => `?next=${encodeURIComponent(next)}`;

/** The URL the browser resolves a Location against: the sign-in route itself. */
const BASE = `${TEST_ORIGIN}/api/auth/login`;
const isApiPath = (pathname: string) => pathname === "/api" || pathname.startsWith("/api/");

/**
 * The property the route exists to keep: resolved as a browser resolves a Location, the value
 * stays on this origin and outside the API. The pathname is also decoded once and resolved
 * again, which is what a normalising edge in front of the Worker would do.
 */
function expectStaysInApp(value: string, context: string) {
  const url = new URL(value, BASE);
  expect(url.origin, context).toBe(TEST_ORIGIN);
  expect(isApiPath(url.pathname), `${context} resolves to ${url.pathname}`).toBe(false);
  const decoded = new URL(decodeURIComponent(url.pathname), BASE);
  expect(decoded.origin, `${context} (decoded once)`).toBe(TEST_ORIGIN);
  expect(isApiPath(decoded.pathname), `${context} decodes to ${decoded.pathname}`).toBe(false);
}

const ACCEPTED: [label: string, value: string][] = [
  ["the root", "/"],
  ["a plain path", "/trips"],
  ["a nested path", "/trips/trip-fake-1/itinerary"],
  ["a path with a query", "/trips/trip-fake-1?tab=expenses&sort=date"],
  ["a path with a fragment", "/trips/trip-fake-1#day-2"],
  ["a path with a trailing slash", "/trips/"],
  ["a one-segment trip path", "/trips/abc"],
  ["a path with a query and a fragment", "/trips/abc?tab=x#frag"],
  ["a percent escape in the query", "/trips?q=a%20b"],
  ["a percent escape in the fragment", "/trips#a%20b"],
  ["a dot inside a segment", "/trips/a.b"],
  ["a segment that only starts with a dot", "/.well-known/x"],
  ["a segment that only ends with a dot", "/trips./x"],
  ["a segment of three dots", "/trips/.../x"],
  ["a query containing //, a backslash, .. and %2F", "/trips?u=//x/..%2F\\y"],
  ["a fragment containing //, a backslash, .. and %2e", "/trips#//x/../%2e\\y"],
  ["a query that names the API", "/trips?next=/api/trips"],
  ["a query that is a dot segment", "/trips?.."],
  ["a path that only begins with the letters api", "/apiary"],
  ["a path with api in a later segment", "/trips/api/notes"],
  ["an upper-case /API, which the Worker does not treat as the API", "/API/x"],
  ["a URL carried inside the query", "/trips?from=https://other.test/x"],
  ["a backslash in the query", "/trips?q=a\\b"],
  ["exactly 512 characters", pathOfLength(MAX)],
];

const REJECTED: [label: string, value: string][] = [
  ["an empty string", ""],
  ["a relative path", "trips"],
  ["a dot-relative path", "./trips"],
  ["a query only", "?next=/trips"],
  ["a protocol-relative URL (//host)", "//evil.test"],
  ["a protocol-relative URL with a path", "//evil.test/trips"],
  ["three leading slashes", "///evil.test"],
  ["a slash then a backslash (/\\host)", "/\\evil.test"],
  ["a backslash then a slash", "\\/evil.test"],
  ["two backslashes", "\\\\evil.test"],
  ["an absolute https URL", "https://evil.test/trips"],
  ["an absolute http URL", "http://evil.test/"],
  ["an absolute URL of this origin", `${TEST_ORIGIN}/trips`],
  ["a scheme without slashes", "https:evil.test"],
  ["a javascript: URL", "javascript:alert(1)"],
  ["a data: URL", "data:text/html,x"],
  ["a leading space before a path", " /trips"],
  ["an API path", "/api/trips"],
  ["an API path with a query", "/api/trips?x=1"],
  ["the API sign-in route itself", "/api/auth/login?next=/trips"],
  ["the API root with a trailing slash", "/api/"],
  ["the bare /api", "/api"],
  ["the bare /api with a query", "/api?x=1"],
  ["the bare /api with a fragment", "/api#x"],
  ["a tab between two slashes", "/\t/evil.test"],
  ["a newline between two slashes", "/\n/evil.test"],
  ["a carriage return between two slashes", "/\r/evil.test"],
  ["a tab inside /api/", "/a\tpi/trips"],
  ["a NUL", "/trips\u0000"],
  ["a CRLF header injection", "/trips\r\nSet-Cookie: x=1"],
  ["an escape character", "/trips\u001b[0m"],
  ["the last C0 control (U+001F)", "/trips\u001f"],
  ["DEL (U+007F)", "/trips\u007f"],
  ["the first C1 control (U+0080)", "/trips\u0080"],
  ["a C1 control (U+0085, next line)", "/trips\u0085"],
  ["the last C1 control (U+009F)", "/trips\u009f"],
  ["513 characters", pathOfLength(MAX + 1)],
  ["a very long value", pathOfLength(10_000)],
  // The path must mean the same thing to the Worker, the browser and the edge (4.2, amended).
  ["a percent escape in the path", "/trips/a%20b"],
  ["a percent-encoded slash in the path", "/trips%2Fabc"],
  ["a lone percent sign in the path", "/trips/100%"],
  ["/api\\x (a browser reads the backslash as a slash)", "/api\\x"],
  ["/api\\ alone", "/api\\"],
  ["a backslash anywhere in the path", "/trips\\abc"],
  ["/./api/x (dot segment removed by the browser)", "/./api/x"],
  ["/x/../api/x (dot-dot segment removed by the browser)", "/x/../api/x"],
  ["/x\\..\\api\\x (backslashes and dot-dot together)", "/x\\..\\api\\x"],
  ["/%2e/api/x (encoded dot segment)", "/%2e/api/x"],
  ["/x/%2E%2E/api/x (encoded dot-dot segment)", "/x/%2E%2E/api/x"],
  ["/x/.%2e/api/x (half-encoded dot-dot segment)", "/x/.%2e/api/x"],
  ["/.\\api/x (dot segment closed by a backslash)", "/.\\api/x"],
  ["/%61pi/x (encoded letter of api)", "/%61pi/x"],
  ["/ap%69/x (another encoded letter of api)", "/ap%69/x"],
  ["/.//api/x (dot segment then an empty segment)", "/.//api/x"],
  ["/.//evil.test (a path that re-serialises to //host)", "/.//evil.test"],
  ["/x/..//evil.test", "/x/..//evil.test"],
  ["an empty segment inside the path", "/trips//abc"],
  ["/api with a trailing space", "/api "],
  ["/api with several trailing spaces", "/api   "],
  ["/api/ with a trailing space", "/api/ "],
  ["/x/.. with a trailing space", "/x/.. "],
  ["/. with a trailing space", "/. "],
  ["a trailing dot segment", "/trips/."],
  ["a trailing dot-dot segment", "/trips/.."],
  ["a lone dot segment", "/."],
  ["a lone dot-dot segment", "/.."],
  ["a dot segment before a query", "/x/..?y=1"],
  ["a dot segment before a fragment", "/x/.#y"],
  ["/x/../api (dot-dot into the bare /api)", "/x/../api"],
];

describe("safeNext", () => {
  it.each(ACCEPTED)("keeps %s unchanged", (_label, value) => {
    expect(safeNext(value)).toBe(value);
  });

  it.each(REJECTED)("returns / for %s", (_label, value) => {
    expect(safeNext(value)).toBe("/");
  });

  it("returns / when next is missing", () => {
    expect(safeNext(undefined)).toBe("/");
  });

  it.each([
    ["null", null],
    ["a number", 7],
    ["an array", ["/trips"]],
    ["an object", { toString: () => "/trips" }],
  ])("returns / for %s, which is not a string", (_label, value) => {
    expect(safeNext(value as unknown as string)).toBe("/");
  });

  it("accepts the character just outside each control range", () => {
    expect(safeNext("/trips x")).toBe("/trips x"); // U+0020
    expect(safeNext("/trips~")).toBe("/trips~"); // U+007E
    expect(safeNext("/trips ")).toBe("/trips "); // U+00A0
    expect(safeNext("/café")).toBe("/café");
  });

  it("the length limit is 512: 512 is kept, 513 is not", () => {
    expect(pathOfLength(MAX)).toHaveLength(512);
    expect(safeNext(pathOfLength(MAX))).toHaveLength(512);
    expect(safeNext(pathOfLength(MAX + 1))).toBe("/");
  });

  it("returns the value it was given or /, never a rewritten form", () => {
    for (const [, value] of [...ACCEPTED, ...REJECTED]) {
      expect([value, "/"], JSON.stringify(value)).toContain(safeNext(value));
    }
  });

  it("whatever it returns resolves, as a browser would resolve it, to this origin and outside the API", () => {
    for (const [, value] of [...ACCEPTED, ...REJECTED]) {
      const out = safeNext(value);
      expect(out.startsWith("/"), JSON.stringify(value)).toBe(true);
      expectStaysInApp(out, JSON.stringify(value));
    }
  });

  // Every string of up to five of these pieces after a leading slash. The pieces are the ones a
  // browser or an edge normalises: separators, dot segments, escapes, spaces, a tab, the word api.
  it("no combination of separators, dots, escapes and api resolves into the API or another origin", () => {
    const pieces = ["/", "\\", ".", "..", "api", "x", "%2e", "%2F", "%5C", "%61pi", " ", "\t", "?", "#", "evil.test"];
    const escaped: string[] = [];
    let checked = 0;
    const walk = (value: string, depth: number) => {
      const out = safeNext(value);
      checked++;
      if (out !== "/") {
        if (out !== value) escaped.push(`${JSON.stringify(value)} was rewritten`);
        const url = new URL(out, BASE);
        const decoded = new URL(decodeURIComponent(url.pathname), BASE);
        if (url.origin !== TEST_ORIGIN || decoded.origin !== TEST_ORIGIN || isApiPath(url.pathname) || isApiPath(decoded.pathname)) {
          escaped.push(`${JSON.stringify(value)} -> ${url.href}`);
        }
      }
      if (depth < 5) for (const piece of pieces) walk(value + piece, depth + 1);
    };
    walk("/", 0);
    expect(checked).toBeGreaterThan(800_000);
    expect(escaped.slice(0, 20)).toEqual([]);
  });
});

describe("GET /auth/login", () => {
  it("answers 302 to the given path with Cache-Control: no-store", async () => {
    const res = await login(withNext("/trips/trip-fake-1"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/trips/trip-fake-1");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps the query and fragment of next", async () => {
    const res = await login(withNext("/trips/trip-fake-1?tab=expenses&sort=date#day-2"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/trips/trip-fake-1?tab=expenses&sort=date#day-2");
  });

  it.each([
    ["no query at all", ""],
    ["an empty next", "?next="],
    ["next with no value", "?next"],
    ["another parameter only", "?other=/trips"],
  ])("redirects to / with %s", async (_label, query) => {
    const res = await login(query);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("needs no auth header and sets no cookie", async () => {
    const res = await login(withNext("/trips"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/trips");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("is served at /auth/login as well as /api/auth/login", async () => {
    const res = await login(withNext("/trips"), "");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/trips");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  // The query is decoded once before safeNext sees it, so an encoded attack must not survive.
  it.each([
    ["%2F%2Fevil.test", "?next=%2F%2Fevil.test"],
    ["/%2Fevil.test", "?next=/%2Fevil.test"],
    ["%2F%5Cevil.test", "?next=%2F%5Cevil.test"],
    ["/%5Cevil.test", "?next=/%5Cevil.test"],
    ["%2F%09%2Fevil.test (tab)", "?next=%2F%09%2Fevil.test"],
    ["%2F%0A%2Fevil.test (newline)", "?next=%2F%0A%2Fevil.test"],
    ["%2F%0D%2Fevil.test (carriage return)", "?next=%2F%0D%2Fevil.test"],
    ["an unencoded //evil.test", "?next=//evil.test"],
    ["an unencoded /\\evil.test", "?next=/\\evil.test"],
    ["an encoded absolute URL", `?next=${encodeURIComponent("https://evil.test/trips")}`],
    ["an unencoded absolute URL", "?next=https://evil.test/trips"],
    ["an encoded javascript: URL", `?next=${encodeURIComponent("javascript:alert(1)")}`],
    ["an encoded API path", "?next=%2Fapi%2Ftrips"],
    ["an unencoded API path", "?next=/api/trips"],
    ["the sign-in route itself", `?next=${encodeURIComponent("/api/auth/login?next=/trips")}`],
    ["the bare /api", "?next=/api"],
    ["an encoded NUL", "?next=/trips%00"],
    ["an encoded CRLF", "?next=/trips%0D%0ASet-Cookie:%20x=1"],
    ["an encoded DEL", "?next=/trips%7F"],
    ["an encoded C1 control (U+0085)", "?next=/trips%C2%85"],
    ["a relative path", "?next=trips"],
    ["513 characters", `?next=${pathOfLength(MAX + 1)}`],
    ["a percent escape left in the path after decoding", "?next=/trips/a%2520b"],
    ["/%2e/api/x, double encoded", "?next=/%252e/api/x"],
    ["/x/%2E%2E/api/x, double encoded", "?next=/x/%252E%252E/api/x"],
    ["/%61pi/x, double encoded", "?next=/%2561pi/x"],
    ["/%2e/api/x with its slashes double encoded too", "?next=%252F%252e%252Fapi%252Fx"],
    ["an encoded /api%5Cx", "?next=/api%5Cx"],
    ["an encoded /./api/x", "?next=%2F.%2Fapi%2Fx"],
    ["an encoded /x/../api/x", "?next=%2Fx%2F..%2Fapi%2Fx"],
    ["an encoded /.//evil.test", "?next=%2F.%2F%2Fevil.test"],
    ["/api with an encoded trailing space", "?next=/api%20"],
    ["/api with a trailing plus", "?next=/api+"],
    ["/x/.. with an encoded trailing space", "?next=/x/..%20"],
  ])("redirects to / for next=%s", async (_label, query) => {
    const res = await login(query);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("a double-encoded //host is not decoded twice into another origin", async () => {
    const res = await login("?next=%252F%252Fevil.test");
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(new URL(location, `${TEST_ORIGIN}/api/auth/login`).origin).toBe(TEST_ORIGIN);
    expect(location.startsWith("//")).toBe(false);
  });

  it("accepts a next of exactly 512 characters", async () => {
    const res = await login(`?next=${pathOfLength(MAX)}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(pathOfLength(MAX));
  });

  it.each([
    ["safe first, hostile second", "?next=/trips&next=//evil.test"],
    ["hostile first, safe second", "?next=//evil.test&next=/trips"],
  ])("with next given twice (%s) never leaves this origin", async (_label, query) => {
    const res = await login(query);
    expect(res.status).toBe(302);
    expect(["/", "/trips"]).toContain(res.headers.get("location"));
  });

  it("keeps a percent escape in the query of next, which is decoded once only", async () => {
    const res = await login("?next=/trips%3Fq%3Da%2520b");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/trips?q=a%20b");
  });

  it("the Location of every answer resolves to this origin, outside the API", async () => {
    for (const [, value] of [...ACCEPTED, ...REJECTED]) {
      const res = await login(withNext(value));
      expect(res.status, JSON.stringify(value)).toBe(302);
      const location = res.headers.get("location");
      expect(location, JSON.stringify(value)).not.toBeNull();
      expectStaysInApp(location!, JSON.stringify(value));
      expect(res.headers.get("cache-control"), JSON.stringify(value)).toBe("no-store");
    }
  });

  it.each([
    ["accented Latin", "/trips/caf\u00e9"],
    ["CJK in the path and a symbol in the query", "/trips/\u65c5\u884c?q=\u2603"],
    ["a full-width solidus and full stops", "/\uff0e\uff0e\uff0fapi\uff0fx"],
  ])("a non-ASCII next (%s) is answered without a server error and stays in the app", async (_label, value) => {
    const res = await login(withNext(value));
    expect(res.status).toBeLessThan(500);
    expect(res.status).toBe(302);
    expectStaysInApp(res.headers.get("location") ?? "", JSON.stringify(value));
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("%s does not redirect", async (method) => {
    const res = await anonymous()(`/api/auth/login${withNext("/trips")}`, { method, redirect: "manual" });
    expect(res.status < 300 || res.status >= 400, `status ${res.status}`).toBe(true);
    expect(res.status).toBeLessThan(500);
    expect(res.headers.get("location")).toBeNull();
  });

  it("is not in the OpenAPI document", async () => {
    const res = await anonymous().get("/api/openapi.json");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { paths: Record<string, unknown> };
    const paths = Object.keys(doc.paths);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths).not.toContain("/auth/login");
  });
});

// The Access application's domain is "<host>/api/*". With no page to return to, Access sends the
// browser to that domain as written. The Worker turns that literal path into the app's start page.
describe("the Access application's own address, /api/*", () => {
  it.each(["/api/*", "/api/%2A", "/api/*?utm=x"])("GET %s redirects to the app", async (path) => {
    const res = await anonymous().get(path, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it.each(["POST", "PUT", "DELETE"])("%s /api/* does not redirect", async (method) => {
    const res = await anonymous()("/api/*", { method, redirect: "manual" });
    expect(res.headers.get("location")).toBeNull();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it.each(["/api/x*", "/api/*/trips", "/api/**", "/*"])("GET %s is not treated as that address", async (path) => {
    const res = await anonymous().get(path, { redirect: "manual" });
    expect(res.headers.get("location")).toBeNull();
  });
});
