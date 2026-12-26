---
name: playwright-recon
description: Use when writing, fixing, or debugging Playwright/TypeScript E2E tests against a production SPA (React/Next.js, Radix UI, Vaul drawers, shadcn/ui). Captures hard-earned patterns — recon-first methodology, click escalation (why `force: true` is a trap), SPA gotchas (onboarding tours, silent input clamping, invisible occlusion, cached GETs, mobile-vs-desktop DOM), POM patterns (readiness anchors, no-submit invariant, viewport-aware helpers), selector priority stacks, and skip-strategy categorisation. Trigger on prompts like "write a Playwright test", "fix flaky E2E", "why does my click time out", "test against a real SPA", "recon the DOM", or when working on `tests/*.spec.ts` / `playwright.config.ts` files.
---

# Writing Playwright tests against real-world SPAs

Patterns from maintaining a 400+ test suite on an active production SPA. Every rule here is backed by a real failure that cost at least one round of recon.

The single most important rule: **recon live before writing, not after**. Assumptions about DOM structure, click handlers, event listeners, and visibility are wrong roughly half the time. A 5-minute probe with Playwright MCP or chrome-devtools beats 30 minutes of debugging a failing test every time.

## 1. Recon-first workflow

Before writing any test that interacts with the UI, do this:

1. **Navigate live** via Playwright MCP (or chrome-devtools MCP) to the exact URL the test will hit — both desktop (1280×800) AND mobile (393×852) viewports.
2. **Dismiss any onboarding/tour** that fires on a fresh browser context. Most SPAs ship a "first visit" tooltip the test will also see.
3. **Enumerate candidate selectors** with `evaluate()` — list every element matching the intent, with bounding box, `role`, `aria-label`, `data-label`, and `data-state`.
4. **Try a native `.click()`** and observe. If it works, note the exact selector. If it times out, read the retry log — Playwright tells you WHICH overlay intercepted.
5. **Capture a screenshot** at the critical moment (overlay opened, menu expanded). Visual proof beats DOM inspection for layout bugs.

Only after this, write the test. The selector choice, the click method, and the wait pattern all come from what the recon showed.

```ts
// Example: recon output → spec code
// Recon via MCP: trigger button has textContent "Search", role=button,
// aria-haspopup="dialog". Normal click times out (overlay intercepts).
// dispatchEvent('click') works.
const trigger = page.getByRole('button', { name: 'Search', exact: true }).first();
await trigger.dispatchEvent('click');
```

See `references/recon-workflow.md` for the full step-by-step methodology.

## 2. Selector priority (most stable → least)

1. **Stable `data-label` / `data-testid`** — team-owned stable attributes. The single best selector. Grep the frontend source for them.
2. **`getByRole(role, { name, exact: true })`** — ARIA accessible-name tree. Survives most refactors.
3. **`getByRole(role).filter({ hasText })`** — when labels carry dynamic suffixes (e.g., `Buy` becoming `Buy BTC` on authenticated pages). `exact: true` would break.
4. **`.filter({ visible: true }).first()` or `.last()`** — when the same selector matches multiple elements, one hidden. `.last()` often gets the innermost (deepest DOM) match — useful for nested text wrappers.
5. **CSS attribute selectors (`input[inputmode="decimal"]:not([disabled])`)** — survives React re-renders because filtering is in the locator, not a one-shot read.
6. **`getByText(regex)`** — flexible but noisy; always pair with `.filter({ visible: true })`.
7. **DOM walk in `evaluate()`** — last resort for icon-only buttons with no label.

**Anti-pattern:** `combos.nth(i)` after an `await combos.nth(i).textContent(...)` discovery loop. React may re-render between the read and the use; the index now points elsewhere. Prefer filter-based locators that re-evaluate on access.

See `references/selector-strategies.md` for each layer with worked examples.

## 3. Click escalation chain

`.click()` fails under many conditions. Here's the escalation order and WHEN each works:

| Attempt | What it does | When it helps | When it silently fails |
|---|---|---|---|
| `.click()` | Full actionability: visible, enabled, stable, not obscured. Synthesizes mousedown/mouseup/click. | Happy path. | Overlay intercepts (times out). |
| `.click({ force: true })` | Bypasses actionability checks. Fires pointer events at centre coords. | Transient animation blocking actionability. | **Overlay still intercepts the pointer event — handler never fires. Playwright reports success. THIS IS THE DANGEROUS ONE.** |
| `.dispatchEvent('click')` | Fires `click` event directly on the target node. Bypasses hit-testing entirely. | Overlay intercepts. React `onClick` listeners. Vaul drawers. | Radix Select trigger (listens for `pointerdown`, not `click`). |
| `.dispatchEvent('pointerdown')` + mousedown/mouseup/click chain | Covers the full pointer sequence. | Radix Select triggers. Components that react to `onPointerDown`. | — |
| `.evaluate(el => el.focus())` | Programmatic focus on input. No click needed. | Text input occluded by a header. | Non-input elements. |
| `.evaluate(el => el.click())` | Triggers native `HTMLElement.click()` — a TRUSTED event. | React components that strictly need trusted events. | Almost never. Last-resort. |

**The `safeClick` helper** (see `examples/safeClick.ts`) does `click → dispatchEvent(pointerdown→mousedown→mouseup→click)` in order. It explicitly does NOT include `force: true` — it silently succeeds when an overlay intercepts, masking the real problem and preventing the dispatchEvent fallback from firing.

```ts
import { safeClick } from './examples/safeClick';

// Use for any click that might encounter an overlay or a Radix trigger.
await safeClick(page.getByRole('combobox').first());
```

**For text inputs** that may be covered by a page header, skip `click()` entirely:

```ts
await input.evaluate((el) => (el as HTMLInputElement).focus());
await page.keyboard.type('value', { delay: 80 });
```

See `references/click-escalation.md` for a per-framework listener reference.

## 4. SPA gotchas

### Onboarding / user-tour tooltips

Modern SPAs ship first-visit tooltip tours. These fire on **every fresh browser context** because `localStorage` doesn't persist with `storageState` (which only saves cookies). The tour's backdrop intercepts pointer events on the entire page.

**Fix:** dismiss in the POM's `goto()` method, with proactive `localStorage` flag writes to cover frameworks that check them:

```ts
async goto(): Promise<void> {
  await this.page.goto(this.url, { waitUntil: 'domcontentloaded' });
  // Proactively set tour-seen flags for common frameworks.
  await this.page.evaluate(() => {
    try {
      for (const k of ['tour-seen', 'driver-done', 'hopscotch.state', 'intro-seen']) {
        localStorage.setItem(k, '1');
      }
    } catch {}
  }).catch(() => void 0);
  // Fallback: click the visible Close button.
  const closeBtn = this.page.getByRole('button', { name: /^(Close|Dismiss|Skip)$/i }).first();
  if (await closeBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
    await closeBtn.click().catch(() => this.page.keyboard.press('Escape'));
  }
}
```

### Silent input clamping

SPA money-input fields often **silently reset to 0** when you `fill()` an above-balance value. Validation message never appears because amount=0 is treated as "user hasn't typed yet".

**Fix:** use `.pressSequentially(value, { delay: 80 })` so validation fires on each keystroke before the SPA clamps. Pick a value above typical balance but not absurd (`100 BTC`, not `1e9`).

### Input precision floors

Decimal inputs enforce precision. Typing `0.00000001` into an input with 6-digit precision → truncated to `0.000000`. The `fill()` succeeds, but the SPA treats the value as zero.

**Fix:** pick a value above the precision floor (`0.000001`) that's still below any plausible business minimum.

### Invisible-but-occluding elements

A sticky header at the same viewport Y as an overlay's input: both elements render, but the header is on top in the paint tree. `elementFromPoint(input.center)` returns the header, not the input. Playwright's actionability check sees this and refuses to click.

**Debug:** call `document.elementFromPoint(x, y)` at the target's bounding-box centre. If it returns something other than your target, THAT'S the occluder. Read its classname to find who to dismiss (or route around via `evaluate(focus)`).

### Radix Select vs Vaul Drawer

Both common in Next.js apps, but respond to different events:
- **Vaul drawer trigger**: listens for `click`. `dispatchEvent('click')` works.
- **Radix Select trigger**: listens for `pointerdown`. `dispatchEvent('click')` is a no-op.

Dispatch both in sequence (`pointerdown → click`) to cover both. The `safeClick` helper handles this.

### Mobile ≠ desktop at a DOM level

Not just CSS variations — different components, different interaction patterns. Mobile may nest a tab inside another tab's panel; desktop shows them all flat. Mobile may hide inputs behind a trigger button; desktop renders them inline.

**Fix:** write viewport-aware POM methods. Detect via `page.viewportSize().width < 1024` and branch. Never assume the same selector works on both.

### Cached GETs don't fire `response` event

When the browser serves a response from disk cache, Playwright's `response` event does NOT fire. The `request` event does — it always fires. If a test only listens to responses, it misses cached calls.

**Fix:** listen to BOTH events, de-duplicate by URL+method, and treat status=0 (from request-only) as "cached, OK".

See `references/spa-gotchas.md` for 12 patterns like this.

## 5. POM patterns that scale

### Stable readiness anchor

Pick a signal that renders in both guest AND authenticated views. Headings that only render after auth are bad — they flake under guest-smoke paths.

### Explicit NO-submit for real-money / destructive flows

Three independent layers so an accident at any one doesn't trigger a real transaction:

1. **Spec convention**: no test clicks the submit button.
2. **Runtime guard**: register a `context.route()` handler that aborts destructive endpoints as a backstop. Fails closed by default — every non-safe-method request to `/api/` is aborted unless the caller allowlists it (login, feature-flag POSTs). MUST be installed on the `BrowserContext` (not just one `Page`), awaited BEFORE any navigation, use a URL-predicate function that tests `URL.pathname` (never a glob or full-URL regex — those leak on `?`/`#` terminators and mid-string matches), and paired with `serviceWorkers: 'block'` in the Playwright config. Allowlist entries are anchored (`^...\/?$`) so a destructive suffix can't ride a safe prefix. See `examples/install-order-guard.ts` for the hardened implementation.
3. **POM surface**: the POM has no `submit()` / `place()` / `confirm()` method. Enforced by a self-referential unit test that greps the POM source.

### Fallback chains with isVisible-first probes

Instead of letting `.click()` time out 5s on the wrong selector, probe with `isVisible({ timeout: 1_500 })` and short-circuit. Many layouts have 3-4 candidate selectors (button vs text vs data-label); try each in order with a cheap probe.

```ts
const candidates = [
  page.getByRole('button', { name: /max/i }).first(),
  page.getByRole('button', { name: /^\s*100\s*%\s*$/ }).first(),
  page.getByText(/^Max$/i).first(),
];
let btn: typeof candidates[number] | null = null;
for (const c of candidates) {
  if (await c.isVisible({ timeout: 1_500 }).catch(() => false)) { btn = c; break; }
}
test.skip(!btn, 'no max/100% affordance found');
```

### Scoped row counting with fallback

Common anti-pattern: `locator('[role="tabpanel"]').getByRole('row').count()` returns 0 when the SPA stopped using tabpanel wrappers. Account appears "empty" when it has data.

**Fix:** fall back scope → main → body:

```ts
export async function readRowCountScoped(page, scope) {
  const scoped = await scope.getByRole('row').count().catch(() => 0);
  if (scoped > 0) return Math.max(0, scoped - 1);
  const mainCount = await page.getByRole('main').getByRole('row').count().catch(() => 0);
  if (mainCount > 0) return Math.max(0, mainCount - 1);
  const anyCount = await page.getByRole('row').count().catch(() => 0);
  return Math.max(0, anyCount - 1);
}
```

### Idempotent dismissal

Any POM method that dismisses an overlay (promo dialog, tour, cookie banner) should be safe to call when the overlay isn't present. Use `isVisible` with a short timeout + silent catch.

See `references/pom-patterns.md` for the full catalogue, plus the `examples/pom-template.ts` boilerplate.

## 6. Skip strategies — not every skip is a bug

Skips fall into 5 categories. Treat them differently:

| Category | Example | What to do |
|---|---|---|
| **Real-money / destructive gated** | `RUN_REAL_TRADE=1` for live trade specs | ✅ Keep. By design. |
| **Account data missing** | `no orders on this account`, `no items in picker` | Account-specific. Document in skip reason. Don't delete. |
| **Feature not live on this env** | `endpoint returns 404 on prod` | Proactive API probe + `test.skip(!live, reason)`. Will turn green on release deploy. |
| **Design-documented** | `mobile uses card layout, no table headers` | Add mobile-specific variant OR keep skip with clear comment. |
| **Feature truly gone** | `no pagination controls on this build` | DELETE the spec. Permanent skips are noise. |

**Never delete** a test that fails because of an in-flight release deploy — it may be a useful canary. Mark in the docstring: `KNOWN RED — awaiting deploy`.

**Always provide a clear reason** in `test.skip(condition, 'reason text here')`. The reason appears in the HTML report.

## 7. Debug checklist when a test fails

Before writing another fix, walk through:

1. **Is the deploy up-to-date?** Compare the error message to the current code — maybe CI is running old code.
2. **Is it a flake or a reproduction?** Run twice. Flakes often come from SignalR / WebSocket lag.
3. **Is the failure location the real failure, or a cascade?** A `waitFor({state: 'visible'})` timeout at line 51 might be caused by a silent no-op at line 47.
4. **Does the element exist in DOM but have 0×0 bounding box?** An ancestor with `display: none` makes the whole subtree 0×0.
5. **Is there a DUPLICATE element with the same text?** `.first()` might be grabbing the hidden one. Use `.filter({ visible: true }).first()` or `.last()`.
6. **Does `elementFromPoint(target.center)` return the target?** If not, you've found the occluder.
7. **Does `force: true` "succeed" silently?** If click attempts stop progressing but nothing changes in DOM, force bypassed actionability but the event hit something else.
8. **Does the accessible name match your filter?** `getByRole('button', { name: 'X' })` uses ARIA computed name — includes aria-label, aria-labelledby, textContent, etc. Check what Playwright sees with `page.locator('role=button').all()` + inspect each.

## 8. The expensive mistakes (learn from these)

Each of these cost at least one round of wasted effort:

- **Hardcoded wrong URL.** Spec went to a route that returned 404. Always verify routes with `curl` before trusting a product doc.
- **Used `getByRole({name, exact: true})` on authenticated labels.** Labels gained dynamic suffixes, tests broke. Use `filter({hasText})` when suffix uncertainty exists.
- **`safeClick` had `force: true` between normal and dispatchEvent.** Force silently succeeded on overlay-intercepted elements. The real fix (dispatchEvent) was never reached.
- **Trusted `elementFromPoint` returning the target without checking.** Sticky headers overlaid inputs even though the input's bounding-box said it was visible. Element-from-point revealed the header was in the hit-test path.
- **Index-based `nth(i)` after `textContent()` discovery.** React re-rendered mid-flight; `nth(i)` pointed elsewhere. Always use filter-based locators that re-evaluate on access.
- **Ignored the onboarding tour.** Fresh browser contexts show it every test. Took several rounds to realize this was the root cause of many "flakes".
- **Didn't dismiss promo dialog in POM.goto().** Each test re-hit the same promo, each test needed its own dismiss logic. Centralize in POM.

## Progressive disclosure

For deep-dives on specific subtopics, see:

- `references/click-escalation.md` — Radix vs Vaul vs native button differences, why `force: true` is a trap, trusted vs synthetic events
- `references/selector-strategies.md` — the full stable→brittle locator priority with examples
- `references/spa-gotchas.md` — 12 SPA footguns with fixes (silent clamping, tour tooltips, mobile layouts, cached GETs, RSC hydration, etc.)
- `references/recon-workflow.md` — step-by-step live-DOM investigation methodology
- `references/pom-patterns.md` — the no-submit invariant, viewport-aware helpers, fallback chains, idempotent dismissal

For copy-paste-ready code:

- `examples/safeClick.ts` — the click escalator
- `examples/pom-template.ts` — POM boilerplate with overlay dismissal, readiness anchor, viewport detection
- `examples/install-order-guard.ts` — network-layer safety net for destructive flows

## One-line summary

**Recon live, pick the stablest selector, use `dispatchEvent` not `force: true`, dismiss overlays in `POM.goto()`, and when in doubt — screenshot the viewport.**
