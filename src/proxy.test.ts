import { readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// --- Scenario knobs the mock reads -----------------------------------------
// `mockUser`         — what getUser() resolves to (a refreshed session ⇒ user,
//                      or null for the logged-out path).
// `refreshedCookies` — cookies Supabase writes via setAll() during getUser(),
//                      i.e. the freshly *rotated* auth token. The whole point
//                      of the test is that these must survive onto whatever
//                      response the proxy returns — including redirects.
let mockUser: { id: string } | null = null;
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];
let getUserCalls = 0;

vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: {
      cookies: { setAll: (c: typeof refreshedCookies) => void };
    },
  ) => ({
    auth: {
      // Mirrors real auth-js: an expired access token is transparently
      // refreshed inside getUser(), which rotates the refresh token and
      // pushes the new cookies through setAll() before resolving.
      getUser: async () => {
        getUserCalls += 1;
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        return { data: { user: mockUser } };
      },
    },
  }),
}));

// Imported after the mock is registered.
const { proxy } = await import("./proxy");

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  mockUser = null;
  refreshedCookies = [];
  getUserCalls = 0;
});

afterEach(() => vi.clearAllMocks());

const ROTATED = {
  name: "sb-test-auth-token",
  value: "rotated-refresh-token",
  options: { path: "/", httpOnly: true },
};

describe("proxy — responses tied to a session stay out of shared caches", () => {
  const cacheControl = async (path: string) =>
    (await proxy(new NextRequest(`https://app.test${path}`))).headers.get(
      "cache-control",
    );

  // next.config.ts marks these pages public, for signed-out visitors. The
  // redirect a signed-in user gets on the same URL must not be cached.
  it.each(["/login", "/signup", "/login?invite=abc123"])(
    "marks the redirect off %s as private, even without new cookies",
    async (path) => {
      mockUser = { id: "user-1" };

      expect(await cacheControl(path)).toBe("private, no-store");
    },
  );

  it("marks the redirect to /login as private", async () => {
    expect(await cacheControl("/dashboard")).toBe("private, no-store");
  });

  it.each(["/dashboard", "/manifest.webmanifest"])(
    "marks %s as private when it carries a refreshed cookie",
    async (path) => {
      mockUser = { id: "user-1" };
      refreshedCookies = [ROTATED];

      expect(await cacheControl(path)).toBe("private, no-store");
    },
  );

  it("marks /login as private when it clears a dead session", async () => {
    refreshedCookies = [{ ...ROTATED, value: "" }];

    expect(await cacheControl("/login")).toBe("private, no-store");
  });

  it("leaves the header to next.config.ts for a plain signed-out visit", async () => {
    expect(await cacheControl("/login")).toBeNull();
  });
});

describe("proxy — refreshed auth cookies survive redirects", () => {
  it("carries the rotated token when redirecting a signed-in user off /login", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await proxy(
      new NextRequest("https://app.test/login"),
    );

    // Redirect to /dashboard…
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/dashboard");
    // …and the rotated cookie MUST ride along, otherwise the browser keeps
    // replaying the now-consumed refresh token and the session wedges until
    // the user manually clears cookies.
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("carries the rotated token when redirecting an unauth user to /login", async () => {
    mockUser = null;
    // Even on the logged-out path getUser() may emit cookie writes (e.g.
    // clearing a dead session); those must not be dropped on the redirect.
    refreshedCookies = [{ ...ROTATED, value: "cleared" }];

    const res = await proxy(
      new NextRequest("https://app.test/dashboard"),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.cookies.get(ROTATED.name)?.value).toBe("cleared");
  });

  it("redirects a signed-in user with an invite token to /join/<token>", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await proxy(
      new NextRequest("https://app.test/login?invite=abc123"),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("passes through (no redirect) for a signed-in user on a protected page", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await proxy(
      new NextRequest("https://app.test/dashboard"),
    );

    // No redirect — the normal NextResponse.next() already carries cookies.
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });
});

describe("proxy — dashboard pages need a session", () => {
  // Read from disk so a new dashboard section fails here until the proxy
  // protects it.
  const sections = readdirSync(
    join(import.meta.dirname, "app", "(dashboard)"),
    { withFileTypes: true },
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`);

  it("finds the dashboard sections", () => {
    expect(sections).toContain("/dashboard");
  });

  it.each([...sections, "/flows/abc/runs"])(
    "sends a signed-out visitor of %s to /login",
    async (path) => {
      const res = await proxy(new NextRequest(`https://app.test${path}`));

      expect(res.status).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
    },
  );

  it.each(sections)("lets a signed-in user open %s", async (path) => {
    mockUser = { id: "user-1" };

    const res = await proxy(new NextRequest(`https://app.test${path}`));

    expect(res.headers.get("location")).toBeNull();
  });
});

describe("proxy — password reset", () => {
  it.each([
    "/auth/callback?code=abc&next=/reset-password",
    "/reset-password",
    "/reset-password?error=expired",
    "/forgot-password",
  ])("lets a signed-out visitor open %s", async (path) => {
    const res = await proxy(new NextRequest(`https://app.test${path}`));

    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it.each(["/reset-password", "/forgot-password"])(
    "does not bounce a signed-in user off %s",
    async (path) => {
      // The recovery link signs the user in, and the "request a new link"
      // button has to work for someone who still has a session.
      mockUser = { id: "user-1" };

      const res = await proxy(new NextRequest(`https://app.test${path}`));

      expect(res.headers.get("location")).toBeNull();
    },
  );

  it("leaves the session alone on /auth/callback", async () => {
    // For a session that ended elsewhere, getUser() also deletes the PKCE
    // code verifier, and the callback cannot trade the code without it.
    await proxy(
      new NextRequest("https://app.test/auth/callback?code=abc"),
    );

    expect(getUserCalls).toBe(0);
  });
});
