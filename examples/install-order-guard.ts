import type { BrowserContext, Page } from '@playwright/test';

/**
 * Network-layer safety net for destructive / real-money flows.
 *
 * Fails CLOSED by default: under the configured API base path, every
 * non-safe-method request is aborted before it reaches the server.
 * Callers opt specific paths back in via `options.allowlist` (login,
 * feature-flag fetch-with-POST, other benign mutations their test
 * genuinely needs).
 *
 * Even if a test accidentally triggers a submit (via POM bug,
 * copy-paste, or UI regression), the HTTP request is dropped unless
 * it matches the allowlist.
 *
 * This is ONE of three defensive layers. The others:
 *   - Spec convention: no `test(...)` calls a submit method.
 *   - POM surface: no `submit()`/`place()`/`confirm()` methods exist.
 *
 * ## Threat model (in scope)
 *
 * This guard protects a test suite from accidentally executing
 * destructive requests. The failures in scope are:
 *   - A buggy test that clicks the wrong button.
 *   - A POM method that silently added a submit call.
 *   - A UI regression that re-wires which button fires `onClick`.
 *
 * ## Threat model (out of scope)
 *
 *   - Malicious URL construction from a hostile test environment.
 *     The test runner, Playwright, and the SPA under test are trusted;
 *     the guard does not canonicalize percent-encoded paths or defend
 *     against path-traversal in URL schemes.
 *   - Attacker-controlled allowlist regexes. The allowlist is authored
 *     by the test suite owner.
 *   - Server-side request authorisation. For that, use a server
 *     middleware; this helper runs in the browser via Playwright.
 *
 * ## Why deny-by-default
 *
 * An earlier version allowlisted known destructive endpoints
 * (`.../place`, `.../withdraw`, etc.). That fails open when the API
 * adds a new mutation the allowlist doesn't yet know about. Flipping
 * to deny-by-default means new endpoints are blocked until the test
 * suite explicitly opts them in, which is the safe failure mode for
 * a guard.
 *
 * ## Why BrowserContext, not Page
 *
 * `page.route()` only intercepts requests from the one tab. A click
 * that opens a popup, an iframe, or a new tab escapes the guard.
 * `context.route()` covers every page in the context, including ones
 * opened later.
 *
 * ## Why URL-based matching, not globs or string regex
 *
 * Playwright accepts a URL-predicate function as `route()`'s first
 * argument. Both the route scope AND the inner predicate test
 * `URL.pathname` through `isApiPath()`. This eliminates three bypass
 * classes at once:
 *
 *   - Query/fragment smuggling: `https://api.example.com/api?x=../`
 *     would slip a regex like `/\/api(?:\/|$)/` on the full URL
 *     (the `?` is neither `/` nor end-of-string); a pathname test
 *     sees just `/api` and matches cleanly.
 *   - Mid-string false matches: `https://evil.com/?r=/api/orders/x/place`
 *     contains `/api/` but its pathname is `/`. An anchored pathname
 *     regex (`^/api`) rejects it; a non-anchored full-URL regex
 *     would accept it.
 *   - Case / glob differential: a glob like `**` /`api/**` is case-
 *     sensitive; a predicate `/\/api\//i` is not. One regex, applied
 *     once to the parsed pathname, eliminates the gap.
 *
 * ## Why async
 *
 * `route()` returns a Promise. If the caller doesn't await, navigation
 * can start before the guard is active — a race the guard loses.
 * Always `await installOrderPlacementGuard(context)` in `beforeEach`
 * BEFORE any `page.goto(...)`.
 *
 * ## Recommended Playwright config
 *
 * Also block service workers in the project config so a cached SW
 * can't serve destructive requests from behind the guard:
 *
 *   // playwright.config.ts
 *   use: {
 *     serviceWorkers: 'block',
 *   }
 *
 * ## Usage
 *
 * Allowlist regexes are tested against `URL.pathname` (never the query
 * string or fragment), so `?` and `#` can't appear. Anchor every
 * pattern with `^` and `$` (or `\/?$`) so a destructive suffix can't
 * be smuggled onto a safe prefix.
 *
 *   const SAFE_MUTATIONS: readonly RegExp[] = [
 *     // Login/logout/refresh POSTs the auth fixture performs.
 *     /^\/api\/auth\/(login|logout|refresh)\/?$/i,
 *     // Feature-flag evaluation POSTs.
 *     /^\/api\/flags\/evaluate\/?$/i,
 *   ];
 *
 *   test.beforeEach(async ({ context }) => {
 *     await installOrderPlacementGuard(context, { allowlist: SAFE_MUTATIONS });
 *   });
 */

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Default API base path. Apps mounted at a sub-route (e.g. Next.js
 * `basePath`, Kubernetes ingress path prefix) should override via
 * `options.apiBasePath` — see buildApiPathnameMatcher().
 */
const DEFAULT_API_BASE_PATH = '/api';

/**
 * Build an anchored pathname matcher for the configured API base path.
 * Tested against `URL.pathname`, which NEVER contains `?` or `#` — so
 * an attacker-controlled query string or fragment can't terminate
 * matching early. The `^` anchor plus a literal base prevents false
 * positives from URLs like `https://evil.com/?r=/api/orders/x/place`
 * where `/api/` appears mid-string but isn't the real pathname.
 */
function buildApiPathnameMatcher(basePath: string): (pathname: string) => boolean {
  const trimmed = basePath.replace(/\/+$/, '') || '/';
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match basePath followed by '/' or end-of-pathname. Accept '/' as
  // "whole-host is API" (regex is `^(?:\/|$)`).
  const source = trimmed === '/' ? '^\\/?$|^\\/' : `^${escaped}(?:\\/|$)`;
  const re = new RegExp(source, 'i');
  return (pathname: string) => re.test(pathname);
}

export interface OrderGuardOptions {
  /**
   * API base path to protect. Default `/api`. Pass `/v2/api`,
   * `/app/api`, or `/` to match your product's URL layout. The guard
   * protects every request whose `URL.pathname` starts with this base
   * (terminated by `/` or end of pathname).
   */
  apiBasePath?: string;

  /**
   * Regexes matching mutations the caller considers safe.
   *
   * Each regex is tested against `URL.pathname` (never the query
   * string, fragment, or raw URL string). Pathname never contains
   * `?` or `#`, so patterns MUST be anchored with `^` at the start
   * and `$` (or `\/?$`) at the end. Unanchored patterns like
   * `/\/api\/auth\/login/` match `/api/auth/login/../orders/x/place`
   * — a destructive suffix wearing a safe prefix. The builder below
   * rejects obviously unanchored patterns at install time.
   *
   * Good:  /^\/api\/auth\/(login|logout|refresh)\/?$/i
   * Bad:   /\/api\/auth\/login/i            (unanchored, both ends)
   * Bad:   /^\/api\/orders\/[^\/]+/i        (unanchored at end)
   */
  allowlist?: readonly RegExp[];
}

function assertAnchored(patterns: readonly RegExp[]): void {
  for (const re of patterns) {
    const src = re.source;
    if (!src.startsWith('^') || !/(?:\$|\\\/\?\$)$/.test(src)) {
      throw new Error(
        `[order-guard] allowlist pattern must be anchored with ^ at start and $ at end: /${src}/`,
      );
    }
  }
}

function isBlocked(
  url: URL,
  method: string,
  isApiPath: (p: string) => boolean,
  allowlist: readonly RegExp[],
): boolean {
  // Non-API traffic is not this guard's concern.
  if (!isApiPath(url.pathname)) return false;
  // Safe methods always pass.
  if (SAFE_METHODS.has(method)) return false;
  // Caller-allowed mutations pass. Allowlist regexes are tested against
  // pathname ONLY (no query/fragment) to prevent an attacker-controlled
  // query string from making a destructive path look safe.
  if (allowlist.some((re) => re.test(url.pathname))) return false;
  // Deny-by-default: every other API mutation is treated as destructive.
  return true;
}

function toURL(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * Install the guard on a BrowserContext. Awaited — the guard is active
 * when this resolves. Prefer this over the page-only variant.
 */
function resolveOptions(options: OrderGuardOptions) {
  const allowlist = options.allowlist ?? [];
  assertAnchored(allowlist);
  const isApiPath = buildApiPathnameMatcher(options.apiBasePath ?? DEFAULT_API_BASE_PATH);
  return { allowlist, isApiPath };
}

/**
 * Install the guard on a BrowserContext. Awaited — the guard is active
 * when this resolves. Prefer this over the page-only variant.
 */
export async function installOrderPlacementGuard(
  context: BrowserContext,
  options: OrderGuardOptions = {},
): Promise<void> {
  const { allowlist, isApiPath } = resolveOptions(options);
  // Register with a URL-predicate function. Playwright passes the
  // parsed URL object; we test pathname only — no glob, no mid-string
  // regex, no matcher differential with isBlocked().
  await context.route(
    (u) => isApiPath(u.pathname),
    (route) => {
      const req = route.request();
      const parsed = toURL(req.url());
      if (!parsed) return route.fallback();
      return isBlocked(parsed, req.method().toUpperCase(), isApiPath, allowlist)
        ? route.abort('blockedbyclient')
        : route.fallback();
    },
  );
}

/**
 * Page-only variant for legacy fixtures that don't expose the context.
 * Prefer the context-scoped version — popups and new tabs escape this.
 */
export async function installOrderPlacementGuardOnPage(
  page: Page,
  options: OrderGuardOptions = {},
): Promise<void> {
  const { allowlist, isApiPath } = resolveOptions(options);
  await page.route(
    (u) => isApiPath(u.pathname),
    (route) => {
      const req = route.request();
      const parsed = toURL(req.url());
      if (!parsed) return route.fallback();
      return isBlocked(parsed, req.method().toUpperCase(), isApiPath, allowlist)
        ? route.abort('blockedbyclient')
        : route.fallback();
    },
  );
}

/**
 * Report-only guard for migrating an existing suite. Logs every request
 * that WOULD have been blocked without actually blocking it. Use to
 * surface the full set of legitimate mutations your suite performs,
 * capture those into an allowlist, then switch to the strict version.
 *
 * Logs only method + origin + pathname. Query strings and fragments
 * are omitted because they can carry tokens or session identifiers;
 * the pathname alone is enough to identify a route.
 */
export async function reportOnlyOrderGuard(
  context: BrowserContext,
  options: OrderGuardOptions = {},
): Promise<void> {
  const { allowlist, isApiPath } = resolveOptions(options);
  await context.route(
    (u) => isApiPath(u.pathname),
    (route) => {
      const req = route.request();
      const parsed = toURL(req.url());
      if (parsed && isBlocked(parsed, req.method().toUpperCase(), isApiPath, allowlist)) {
        // eslint-disable-next-line no-console
        console.warn(
          `[order-guard] REPORT-ONLY: ${req.method()} ${parsed.origin}${parsed.pathname} would be blocked in strict mode`,
        );
      }
      return route.fallback();
    },
  );
}
