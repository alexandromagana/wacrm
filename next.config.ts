import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

/**
 * Baseline security headers applied to every response.
 *
 * CSP ships as `Content-Security-Policy-Report-Only` so the browser
 * surfaces violations in the console without blocking anything — once
 * we have confidence nothing legit trips it (two deploys, a pass on
 * every route), flip the key to `Content-Security-Policy` to enforce.
 *
 * The rest of the headers are straight blocks, safe to enforce today:
 *   - HSTS: only meaningful on HTTPS (no-op on http://localhost).
 *   - X-Content-Type-Options / X-Frame-Options / Referrer-Policy:
 *     baseline OWASP hardening, no behavioural cost.
 *   - Permissions-Policy: we don't use camera / microphone / etc, so
 *     deny them. A supply-chain compromise or a forgotten plugin
 *     can't silently opt back in.
 */
const SECURITY_HEADERS = [
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    // Microphone is allowed for same-origin (`self`) so the inbox
    // composer can record voice notes via MediaRecorder. Everything
    // else stays denied — a compromised dependency can't silently grab
    // the camera / geolocation / etc.
    key: "Permissions-Policy",
    value: "camera=(), microphone=(self), geolocation=(), payment=(), usb=()",
  },
  {
    key: "Content-Security-Policy-Report-Only",
    value: [
      "default-src 'self'",
      // Next.js needs 'unsafe-inline' for its inline hydration script
      // and 'unsafe-eval' in dev + some production optimisations.
      // Nonce-based CSP is a later project.
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      // Tailwind + inline style attributes on lots of components.
      "style-src 'self' 'unsafe-inline'",
      // Supabase public-bucket avatars, contact avatars (arbitrary
      // https URLs paste-able from the UI), OG images, data URLs for
      // tiny inline assets.
      "img-src 'self' data: blob: https:",
      // Outbound media previews (blob: from MediaRecorder + file picker)
      // and Supabase public-bucket audio/video the inbox renders.
      "media-src 'self' blob: https://*.supabase.co",
      "font-src 'self' data:",
      // Supabase REST + realtime (WSS). All Meta API calls happen
      // server-side, so graph.facebook.com does not belong here.
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  },
] as const;

/**
 * Pages that must never sit in a shared cache: the dashboard, plus the
 * two entry points a signed-in user goes through (`/` and the invite
 * link, whose URL carries a token). Each entry covers everything below
 * it. src/app/cache-headers.test.ts fails when a folder is added to
 * src/app/(dashboard) without being listed here.
 */
const PRIVATE_PAGES = [
  "/",
  "/agents/:path*",
  "/automations/:path*",
  "/broadcasts/:path*",
  "/contacts/:path*",
  "/dashboard/:path*",
  "/flows/:path*",
  "/inbox/:path*",
  "/join/:path*",
  "/notifications/:path*",
  "/pipelines/:path*",
  "/quotes/:path*",
  "/settings/:path*",
];

const nextConfig: NextConfig = {
  /**
   * Standalone output for Docker / EasyPanel deployments.
   *
   * `next build` emits a self-contained `.next/standalone` folder with
   * its own minimal `server.js` and only the traced `node_modules`,
   * so the runtime image doesn't need the full dependency tree or
   * `next start`. See the Dockerfile — the `runner` stage copies just
   * `.next/standalone`, `.next/static`, and `public`.
   */
  output: "standalone",
  /**
   * Pin the file-tracing root to this project directory.
   *
   * Without this, Next detects multiple lockfiles (the root app +
   * `mcp-server/`, and any lockfile in a parent folder) and infers a
   * workspace root ABOVE the project, nesting the standalone output
   * under `.next/standalone/wacrm/…` and dragging in unrelated files.
   * Pinning the root keeps `server.js` flat at `.next/standalone/`,
   * which is what the Dockerfile copies from.
   */
  outputFileTracingRoot: import.meta.dirname,
  /**
   * Keep the document generators out of the server bundle.
   *
   * `pdf-lib` ships cjs + esm + umd builds; bundling drags several
   * hundred KB of UMD and pako into the server chunks for no gain.
   * Marking them external leaves a plain runtime `require()`, which the
   * file tracer follows reliably into `.next/standalone`.
   *
   * `docxtemplater` / `pizzip` (the Cotizador's .docx/.pptx templating)
   * are multi-build packages of the same shape, and are listed for the
   * same reason.
   */
  serverExternalPackages: [
    "pdf-lib",
    "@pdf-lib/fontkit",
    "docxtemplater",
    "pizzip",
  ],
  /**
   * Cache-Control policy.
   *
   * Why this exists:
   *   Hostinger's CDN was applying `s-maxage=31536000` (1 year) to
   *   prerendered HTML pages by default. When a new deploy shipped
   *   fresh Turbopack chunk hashes, the edge kept serving year-old
   *   HTML referencing chunk filenames that no longer existed on
   *   disk — result: HTML 200, every /_next/static/*.js and .css
   *   came back 404, the page rendered unstyled. Private/incognito
   *   did nothing because the cache is server-side.
   *
   * Strategy:
   *   - /_next/static/* — leave to Next. Turbopack dev chunks can go
   *     stale if we force immutable caching here; Next already emits
   *     the correct production headers for hashed assets.
   *   - /api/*          — no-store. API responses are per-user and
   *     must never be shared across requests at the edge.
   *   - PRIVATE_PAGES   — private, no-store. The proxy refreshes the
   *     session on any page, so these responses can carry a user's new
   *     auth cookie, and signed-out visitors get a redirect to /login
   *     on the same URL. Neither may be replayed to someone else.
   *   - Everything else — public, brief s-maxage + generous
   *     stale-while-revalidate. The edge serves instantly from cache
   *     for the first 5 min, then returns cached content while
   *     refreshing in the background for up to 24 h. A deploy's
   *     chunk-hash drift self-heals within ~5 min with no user-
   *     visible latency.
   *
   *   Note: Next.js does not protect per-user pages from the public
   *   rule. A Cache-Control set here replaces the one the page would
   *   send, so a page that depends on the session has to be listed in
   *   PRIVATE_PAGES. When several rules match, the last one wins, so
   *   the private rule has to stay after the public one. Only
   *   src/proxy.ts can override this file: it sends `private, no-store`
   *   on its redirects and on any response with refreshed auth cookies,
   *   public pages included.
   *
   * Security headers are appended via a separate catch-all rule
   * below — Next.js merges headers from every matching rule, so
   * they apply to every response regardless of which cache rule
   * matched.
   */
  async headers() {
    return [
      {
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/:path((?!_next/static|_next/image|api).*)",
        headers: [
          {
            key: "Cache-Control",
            value:
              "public, max-age=0, s-maxage=300, stale-while-revalidate=86400",
          },
        ],
      },
      ...PRIVATE_PAGES.map((source) => ({
        source,
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      })),
      {
        // Security headers on every response, including /_next/static
        // assets (nosniff matters there) and /api/* (HSTS + referrer-
        // policy don't hurt).
        source: "/:path*",
        headers: [...SECURITY_HEADERS],
      },
      // Password reset. The callback's response sets the session cookies,
      // and the page depends on a cookie, so neither may sit in a shared
      // cache. Has to come after the catch-all above: the last match wins,
      // even over a header the route sets itself.
      ...["/auth/callback", "/reset-password"].map((source) => ({
        source,
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      })),
      {
        // The service worker must never be cached. It falls under the
        // catch-all `s-maxage=300` rule above, and Next merges headers
        // from every matching rule with the LAST one winning — so this
        // entry has to stay at the end of the array. A stale sw.js at
        // the edge means push fixes don't reach devices until the CDN
        // decides to revalidate.
        //
        // Service-Worker-Allowed lets the worker claim the whole origin
        // even though it is served from /sw.js.
        source: "/sw.js",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default withNextIntl(nextConfig);
