# POM patterns — what works at scale

Page Object Models that survived 400+ tests on an active product. Each pattern here replaces a mistake made earlier.

## Readiness anchor: pick one that renders for guest AND auth

Bad anchor: `getByText('Welcome back, Alice')` — only renders when authenticated.
Good anchor: `getByRole('tab', { name: 'Buy', exact: true })` — renders in both guest (login-CTA replaces submit button) and auth views.

Why: smoke tests run anonymous, authenticated tests run with session. ONE readiness check for both avoids branching inside `expectLoaded()`.

```ts
async expectLoaded(): Promise<void> {
  await expect(this.page.getByRole('tab', { name: 'Buy', exact: true }))
    .toBeVisible({ timeout: 15_000 });
}
```

## Explicit overlay dismissal in goto()

Every POM.goto() should dismiss what the fresh-context page shows:
- Promo dialogs
- Onboarding tours
- Cookie banners
- Permission prompts

Doing this in goto() means specs never need to know about overlays.

```ts
async goto(context: string = DEFAULT_CONTEXT): Promise<void> {
  await this.page.goto(`${URL_PREFIX}/${context}`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });
  await this.dismissPromoDialog();
  await this.dismissOnboarding();
  await this.expectLoaded();
}
```

Dismissal methods are idempotent — safe to call when the overlay isn't present.

## The no-submit invariant for real-money / destructive flows

Three independent layers so an accident at any one doesn't trigger a real transaction:

**Layer 1 — Spec convention**: no `test(...)` in a `@readonly` spec clicks the submit button.

**Layer 2 — Runtime guard**: install an awaited `context.route()` handler that aborts calls to destructive endpoints. If a bug causes an accidental click, the request never reaches the API.

Non-obvious requirements for this to actually protect you:
- **Fail closed, don't allowlist specific destructive paths.** A "block the known destructive endpoints" list drifts: every new mutation the product ships is allowed through until someone updates the list. Flip it — deny every non-safe-method request to `/api/` by default, and allowlist the benign mutations the test suite genuinely needs (login, logout, feature-flag evaluation).
- **Scope on the `BrowserContext`, not a single `Page`.** Popups and new tabs otherwise escape the guard.
- **Await the registration BEFORE navigation.** `route()` returns a Promise; navigation that starts before the guard is active runs unguarded.
- **Match on `URL.pathname`, not the raw URL string, and use a URL-predicate function for `route()` scope.** A string regex against the full URL leaks three bypass classes: query-string smuggling (`/api?x=/place` — the `?` is neither `/` nor end-of-string, so a terminator like `(?:\/|$)` fails to match), mid-string false matches (`https://evil.com/?r=/api/orders/x/place` contains `/api/` but its pathname is `/`), and glob/regex case-sensitivity differentials. Testing the parsed pathname with one anchored regex eliminates all three.
- **Anchor every allowlist entry (`^...\/?$`).** An unanchored allowlist regex like `/\/api\/auth\/login/i` matches `/api/auth/login/../orders/x/place` — a destructive suffix wearing a safe prefix. Pathname never contains `?` or `#`, so `$` terminators are safe.
- **Block service workers in the Playwright project config** (`serviceWorkers: 'block'`) so a cached SW can't serve requests from behind the guard.

```ts
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const API_PATHNAME_RE = /^\/api(?:\/|$)/i;
const isApiPath = (pathname: string) => API_PATHNAME_RE.test(pathname);

const SAFE_MUTATIONS: readonly RegExp[] = [
  /^\/api\/auth\/(login|logout|refresh)\/?$/i,
  // Add other benign mutations your suite needs — keep the list short.
];

export async function installOrderPlacementGuard(context: BrowserContext): Promise<void> {
  await context.route(
    (u) => isApiPath(u.pathname),
    (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method().toUpperCase();
      const blocked =
        isApiPath(url.pathname) &&
        !SAFE_METHODS.has(method) &&
        !SAFE_MUTATIONS.some((p) => p.test(url.pathname));
      return blocked ? route.abort('blockedbyclient') : route.continue();
    },
  );
}
```

See `examples/install-order-guard.ts` for the full hardened version with an allowlist option, a page-only fallback, and a report-only mode for incremental rollout.

**Layer 3 — POM surface**: the POM has NO `submit()` / `place()` / `confirm()` method. The only submit-adjacent helper is `submitIsDisabled()`, which just reads state.

**Enforcement**: a self-referential unit test greps the POM source and asserts no forbidden method names exist. Any PR that adds one fails CI.

```ts
// tests/unit/pom-no-submit.test.ts
import * as fs from 'fs';

it('WalletWithdrawPage exposes no submit-adjacent method', () => {
  const src = fs.readFileSync('src/pages/wallet/WalletWithdrawPage.ts', 'utf8');
  expect(src).not.toMatch(/async\s+submit\s*\(/);
  expect(src).not.toMatch(/async\s+place(?:Withdraw|Order)?\s*\(/);
  expect(src).not.toMatch(/async\s+confirm(?:Withdraw|Order)?\s*\(/);
});
```

## Viewport-aware helpers

Don't hardcode mobile vs desktop. Export both sets of constants and let the POM pick:

```ts
export const ORDER_TABS = ['Buy', 'Sell'] as const;
export const VIEW_TABS = ['Chart', 'Order book', 'Recent trades'] as const;
export const ALL_TABS = [...ORDER_TABS, ...VIEW_TABS] as const;

async clickTab(name: typeof ALL_TABS[number]) {
  const isMobile = (this.page.viewportSize()?.width ?? 1280) < 1024;
  if (isMobile) {
    // Switch outer context first — view tabs live inside a nested panel.
    const needsChartContext = VIEW_TABS.includes(name as any);
    const outer = needsChartContext ? 'Chart' : 'Trade';
    await this.outerTab(outer).click();
    await this.page.waitForTimeout(400);
  }
  await this.page.getByRole('tab').filter({ hasText: name }).filter({ visible: true }).first().click();
}
```

Tests don't know (or care) about outer/inner on mobile.

## Fallback chains — short probes before commitments

Many layouts have 2-4 candidate selectors (button vs text node vs data-testid). Try each with a short `isVisible` probe BEFORE committing to a 5s click timeout:

```ts
async pickMaxButton(): Promise<Locator | null> {
  const candidates = [
    this.page.getByRole('button', { name: /^Max$/i }).first(),
    this.page.getByRole('button', { name: /^100\s*%$/ }).first(),
    this.page.getByText(/^(Max|100%)$/i).first(),
  ];
  for (const c of candidates) {
    if (await c.isVisible({ timeout: 1_500 }).catch(() => false)) return c;
  }
  return null;
}
```

Caller: `test.skip(!await pom.pickMaxButton(), 'no max affordance found')` — clean and readable.

## Scoped locators that fall back

Common pattern: a scoped locator misses because the SPA dropped the wrapper. Fall back through broader scopes:

```ts
export async function readRowCountScoped(page: Page, scope: Locator): Promise<number> {
  const scoped = await scope.getByRole('row').count().catch(() => 0);
  if (scoped > 0) return Math.max(0, scoped - 1);
  const mainCount = await page.getByRole('main').getByRole('row').count().catch(() => 0);
  if (mainCount > 0) return Math.max(0, mainCount - 1);
  const anyCount = await page.getByRole('row').count().catch(() => 0);
  return Math.max(0, anyCount - 1);
}
```

Beats "scope returns 0, test skips with 'no data' even though data exists".

## Constants for non-ASCII and RTL labels

Hard-coded strings in the POM break when someone normalizes ZWNJ (U+200C) or swaps a visually-identical character. Export ZWNJ-safe constants:

```ts
// Carefully typed. ZWNJ (U+200C) explicit where relevant.
export const DEPOSIT_METHOD_HEADING = 'Deposit method';
export const DEPOSIT_METHOD_CRYPTO = 'Deposit crypto';
```

Then import these constants everywhere. If a label drifts, fix ONE constant and every spec using it updates.

## Date-stamped recon comments

Every non-obvious selector or workaround gets a dated comment:

```ts
// Recon'd 2026-12-21 on /spot/BTC_USDT at 393x852: the outer "Chart" tab
// must be clicked FIRST before the inner view tabs become visible.
// Verified via Playwright MCP — DOM shows them as 0×0 until outer activates.
const outer = this.page.locator('[role="tablist"]').first()
  .getByRole('tab').filter({ hasText: 'Chart' }).first();
```

Why: six months from now, when the SPA refactors, future-you knows what was originally observed and can verify whether the workaround is still needed.

## Component POMs for shared widgets

Don't duplicate the "coin picker modal" logic across deposit, withdraw, and swap specs. Extract:

```ts
// components/CoinPickerDialog.ts
export class CoinPickerDialog {
  constructor(private readonly page: Page) {}
  async isOpen(): Promise<boolean> { /* ... */ }
  async searchFor(query: string): Promise<void> { /* ... */ }
  async pick(symbol: string): Promise<void> { /* ... */ }
  async hasCoin(symbol: string): Promise<boolean> { /* ... */ }
}
```

Each page POM then composes:

```ts
export class WalletDepositPage {
  readonly coinPicker = new CoinPickerDialog(this.page);
  async pickCoin(sym: string) { return this.coinPicker.pick(sym); }
}
```

## Tags for test categorization

Use `@readonly`, `@writes`, `@smoke`, `@slow` tags in test titles. Projects can filter:

```ts
test('sort table @readonly @slow', async ({ page }) => { /* ... */ });
```

```ts
// playwright.config.ts
{ name: 'smoke', testMatch: /.*@smoke.*/ }
```

## No raw selectors in specs

Specs should only call POM methods. Raw `page.locator(...)` inside a spec is a code smell — the next selector change requires editing N specs.

**Bad:**

```ts
// Inside a spec
await page.locator('button[data-slot="select-trigger"]').click();
```

**Good:**

```ts
// Inside a POM
async switchOrderType(kind: 'market' | 'limit'): Promise<void> { /* ... */ }

// Inside a spec
await spot.switchOrderType('limit');
```

Exception: tag-anchor selectors in smoke specs (`page.getByText('BrandName')`) are fine — they're sanity checks, not interactions.

## Idempotent revert in afterEach

For `@writes` tests that mutate state (favorite, star, flag), revert in `afterEach`:

```ts
test.afterEach(async () => {
  if (!toggled || !pageRef) return;
  const btn = pageRef.locator(FAV_SELECTOR).first();
  if (await btn.isVisible({ timeout: 1_000 }).catch(() => false)) {
    await btn.click().catch(() => void 0);
  }
});
```

Keeps the test environment clean for subsequent runs (and for human users poking at the test account).

## expect.poll for timing-sensitive state

Playwright's `.count()`, `.textContent()`, `.getAttribute()` are one-shot reads. When state updates async, pair with `expect.poll`:

```ts
// BAD — reads once; may fire before SPA updates.
const n = await rows.count();
expect(n).toBeGreaterThan(0);

// GOOD — polls for up to 5s.
await expect.poll(() => rows.count(), { timeout: 5_000 })
  .toBeGreaterThan(0);
```

Especially useful when switching tabs/filters that trigger an async refetch.

## Keep the POM thin

A POM should be ~100-300 lines. If it's growing beyond that, extract:
- Shared widgets into component POMs
- Helpers into `src/helpers/*.ts` (pure functions on a `Locator`/`Page`)
- Constants into `src/constants/*.ts`

Bloated POMs become hard to navigate; thin POMs read like the product's own API.
