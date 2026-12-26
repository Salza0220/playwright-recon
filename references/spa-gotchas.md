# SPA gotchas — things that look like test bugs but are SPA behaviour

Every item here cost at least one round of recon to find. Walk through this list when a test fails for "no obvious reason".

## Silent input clamping

**Symptom:** test fills a numeric input with a large value; expected validation message never appears.

**Reality:** the SPA's input component silently clamps the value to max-allowed (usually the user's balance, which is 0 for test accounts on new coins/products). `input.value` becomes `"0"` or `""`. Validation doesn't fire because the field is "empty".

**Fix:** use `.pressSequentially(value, { delay: 80 })` so React validates per-keystroke before the clamp kicks in. The partial value triggers validation UI, even if the final value gets clamped.

**Pick a realistic over-amount:** `100 BTC` is over any real balance but not so absurd the SPA treats it as garbage. `1e9 BTC` often gets clamped to 0 with no error.

## Input precision floors

**Symptom:** test fills `0.00000001` into an amount input; expected "below minimum" error. Input shows `0.000000`.

**Reality:** input field has `step="0.000001"` (6-digit precision). Anything below that precision rounds to 0.

**Fix:** pick a value above the precision floor but below the business minimum. For 6-digit BTC, use `0.000001` (1e-6).

## Onboarding tour on every fresh context

**Symptom:** many tests fail intermittently with "element not visible" or "intercepts pointer events". Manual repro in a logged-in browser works fine.

**Reality:** the SPA has a first-visit guided tour (Shepherd.js, Driver.js, Intro.js, or custom). It sets a flag in `localStorage` after you dismiss it. `storageState` in Playwright saves COOKIES but NOT localStorage — every fresh test context sees the tour again. The tour's backdrop intercepts pointer events.

**Fix:** dismiss the tour in POM.goto() with a 3-step fallback:
1. Proactively set tour-seen flags in `localStorage` (covers common frameworks).
2. Click the Close button with normal click → dispatchEvent fallback.
3. Press Escape as a last resort.

```ts
async dismissOnboarding(): Promise<void> {
  await this.page.evaluate(() => {
    try {
      for (const k of ['tour-seen', 'driver-done', 'hopscotch.state', 'intro-seen', 'onboarding-seen']) {
        localStorage.setItem(k, '1');
      }
    } catch {}
  }).catch(() => void 0);
  const close = this.page.getByRole('button', { name: /^(Close|Dismiss|Skip|Got it)$/i }).first();
  if (await close.isVisible({ timeout: 2_000 }).catch(() => false)) {
    await close.click({ timeout: 2_000 })
      .catch(() => close.dispatchEvent('click'))
      .catch(() => this.page.keyboard.press('Escape'));
  }
}
```

## Invisible-but-occluding elements

**Symptom:** Playwright reports "element intercepts pointer events" pointing at an element that looks unrelated.

**Reality:** two elements live at the same viewport Y coordinates. One is visually on top (header), the other is a child of a modal/overlay but at the same layer in the stacking context. `elementFromPoint(target.center)` returns the top one.

**Debug recipe:**

```ts
const r = await target.boundingBox();
const topEl = await page.evaluate(({ x, y }) => {
  const el = document.elementFromPoint(x, y);
  return el ? `${el.tagName}.${el.className?.toString().slice(0, 40)} text="${el.textContent?.slice(0, 30)}"` : null;
}, { x: r.x + r.width / 2, y: r.y + r.height / 2 });
console.log('top at centre:', topEl);
```

If the result is not your target, THAT's the occluder.

**Fix options:**
- Dismiss the occluder (if it's a dismissible overlay like a tour).
- For input focus: use `element.focus()` — doesn't go through hit-testing.
- For other clicks: `dispatchEvent('click')` — fires on the target directly.

## Hidden DOM duplicates

**Symptom:** `.first()` grabs the wrong element. Click fires but on the invisible one; nothing changes.

**Reality:** React renders two instances of the same component — one for desktop (shown at md+), one for mobile (shown at <md). Both have the same accessible name. `.first()` returns the first in DOM order, which is often the hidden one.

**Fix:** `.filter({ visible: true }).first()`. Or scope to the visible ancestor:

```ts
page.locator('[role="main"]').getByRole('button', { name: 'X' })
```

## Mobile ≠ desktop at a DOM level

**Symptom:** test passes on desktop, fails on mobile with "element not found".

**Reality:** the SPA ships fundamentally different components for mobile vs desktop — not just CSS. Mobile may nest tabs inside outer tab panels, hide inputs behind trigger buttons, or completely replace tables with card lists.

**Fix:** write viewport-aware POM methods. Branch on `page.viewportSize().width < 1024`. Switch outer context before clicking inner elements if needed.

```ts
async clickTab(name: string) {
  const isMobile = (this.page.viewportSize()?.width ?? 1280) < 1024;
  if (isMobile && INNER_TABS.includes(name)) {
    await this.outerTab('Charts').click();
    await this.page.waitForTimeout(400);
  }
  await this.page.getByRole('tab').filter({ hasText: name }).filter({ visible: true }).first().click();
}
```

## Radix Portal element lookup

**Symptom:** click a Radix `<Select>` trigger, then wait for the option inside — option never appears.

**Reality:** Radix renders options in a **Portal** (outside the normal DOM tree, usually appended to `<body>`). Scoped locators (`dialog.getByRole('option')`) miss it. But `page.getByRole('option')` finds it.

**Fix:** don't scope option lookups. Use `page.getByRole('option', { name })` directly.

## React Server Components (RSC) hydration race

**Symptom:** test navigates, immediately calls `.click()` on a button — "element not found" or "not clickable yet".

**Reality:** RSC pages render server-side HTML first (no JS listeners). Hydration attaches React listeners async. During the window between first paint and hydration, clicks go nowhere.

**Fix:**
- Wait for a hydration signal (a client-only element appears, or an authenticated `/api/me` call fires).
- `page.goto(url, { waitUntil: 'domcontentloaded' })` returns too early. Use `'networkidle'` for RSC pages (slower but reliable).
- In POM.expectLoaded(): pick an anchor that's client-rendered, not server-rendered.

## Dynamic iframes (chart widgets, 3rd-party embeds)

**Symptom:** test waits for an iframe; times out even though it's visually there.

**Reality:** the iframe is injected by JS AFTER DOM ready. `page.frameLocator('iframe')` only works after the frame mounts. Chart libraries also often inject into a nested iframe (iframe-inside-iframe) for sandbox isolation.

**Fix:** poll for the iframe to appear + resolve to the deepest frame containing the chart UI.

```ts
await expect.poll(() => page.locator('iframe[src*="chart-provider"]').count())
  .toBeGreaterThan(0);
```

## Cached GETs don't fire `response` event

**Symptom:** spec listens for `page.on('response')` to confirm an API call fired; test fails with "endpoint never called".

**Reality:** when the browser serves a response from disk cache, Playwright's `response` event does NOT fire. The `request` event does — it always fires. If your test only listens to responses, it misses cached calls.

**Fix:** listen to BOTH events, de-duplicate by URL+method, and treat status=0 (from request-only) as "cached, OK".

```ts
const captured: Array<{ status: number; url: string }> = [];
page.on('request', (r) => {
  if (r.url().includes('/api/notifications/count')) {
    captured.push({ status: 0, url: r.url() });
  }
});
page.on('response', (r) => {
  if (r.url().includes('/api/notifications/count')) {
    // Update last matching entry with real status, or push new.
    const idx = captured.findLastIndex((c) => c.url === r.url());
    if (idx >= 0) captured[idx].status = r.status();
    else captured.push({ status: r.status(), url: r.url() });
  }
});
```

Then in assertion: accept `status === 0` as evidence the request fired.

## SPA silently swallows errors

**Symptom:** you mock a 500 on `/api/some-endpoint`, expect an error popup. The popup doesn't appear.

**Reality:** many SPAs treat non-critical GETs as "fail silently, show 0 / empty state". `/notifications/count` 500 → show no badge. `/currencies/prices/latest` 500 → show stale data. Not a bug — intentional UX.

**Fix:** either accept the silent behaviour as correct (annotate as a finding, pass the test), or test a CRITICAL endpoint whose failure SHOULD show a popup (place-order, submit-form).

## Pointer events disabled while animating

**Symptom:** test waits for a modal to open, immediately clicks a button inside — "element not stable" or the click doesn't register.

**Reality:** some UI libraries set `pointer-events: none` during open/close animations to prevent double-clicks. The animation might be 200-400ms.

**Fix:** `page.waitForTimeout(400)` after triggering an animation, OR wait for an attribute change (`data-state="open"` on Radix dialogs).

## i18n-swapped text breaks text-based locators

**Symptom:** test was passing in one language; after switching the app to another, every `getByText('Buy')` breaks.

**Reality:** labels aren't translated — they're swapped for different ones. Locators pin the language.

**Fix:**
- Prefer `getByRole` with a regex: `page.getByRole('button', { name: /Buy|Acheter|Kaufen/i })`.
- Or pin the locale in global-setup: `setLocale('en-US')`.
- Or use data-testid (language-agnostic).

## RTL text handling

**Symptom:** test works with LTR content but breaks for right-to-left (Arabic, Hebrew, Persian, Urdu).

**Reality:** RTL text can include:
- Zero-width joiners (U+200C, U+200D) that break `exact: true` matches.
- Mixed LTR/RTL segments where visual order ≠ DOM order.
- Different Unicode characters for visually-identical glyphs (Arabic Yeh ي vs Persian Yeh ی).

**Fix:**
- Normalize ZWNJ in constants: store the actual bytes, not a visually-identical paste.
- Use `filter({ hasText })` instead of `exact: true` when ZWNJ placement is uncertain.
- Export constants from one module so a Unicode fix propagates everywhere.

## Service Worker caching stale JS

**Symptom:** you pushed a frontend fix; the test still runs against the old behaviour.

**Reality:** a Service Worker cached the old JS bundle. Playwright's fresh context DOES get fresh storage, but the SW cache can persist in some setups.

**Fix:** in global-setup, unregister service workers:

```ts
await context.serviceWorkers().forEach((sw) => sw.unregister());
```

## Date-formatting locale mismatch

**Symptom:** spec expects a specific date format, gets a different one.

**Reality:** the SPA formats dates based on browser `Intl.DateTimeFormat` default or a user preference. Playwright's default locale might not match.

**Fix:** set the locale explicitly in the test project config, OR match multiple formats via regex.

```ts
// playwright.config.ts
use: {
  locale: 'en-US',
  timezoneId: 'UTC',
}
```
