# Selector strategies — deep dive

The right selector is the difference between a test that lives six months and one that breaks on the next CSS tweak. Pick from the most stable layer first.

## The priority stack

```
   ↑ Most stable — survives CSS/layout/i18n changes
   │
   │  1. data-label / data-testid (team-owned stable attributes)
   │  2. ARIA role + accessible name (exact match)
   │  3. ARIA role + filter({ hasText }) (substring match for dynamic suffixes)
   │  4. getByText(exact text) + filter({ visible: true })
   │  5. CSS attribute selectors (input[name="X"], input:not([disabled]))
   │  6. getByText(regex) + filter({ visible: true }).first() or .last()
   │  7. DOM walk in evaluate() (for icon-only buttons with no label)
   │
   ↓ Least stable — breaks on styling changes, invisible elements, layout shifts
```

## Layer 1 — Stable data attributes

The team owns them. They don't change for styling reasons. If the product has them, use them exclusively.

Common conventions:
- `data-testid="..."` — most popular across React ecosystems
- `data-cy="..."` — Cypress convention, sometimes present even when using Playwright
- `data-label="..."` — custom, team-specific
- `data-automation-id="..."` — enterprise convention

**Tip:** when a stable attribute exists but isn't easy to find, GREP THE FRONTEND SOURCE. If you have read access to the product repo:

```bash
grep -rE 'data-(testid|label|cy|automation-id)="[^"]+"' src/
```

This finds every stable selector in the codebase. Filter by the feature area to find the ones for your test.

## Layer 2 — ARIA role + exact name

```ts
page.getByRole('button', { name: 'Submit', exact: true })
```

Playwright computes the accessible name per WAI-ARIA rules:
1. `aria-labelledby` content
2. `aria-label` attribute
3. The element's `textContent` (for buttons, links, options)
4. The `alt` attribute (for `<img>` role)
5. The `title` attribute

`{ exact: true }` requires full-string equality after whitespace normalization. Good for stable labels. Bad for labels with dynamic parts ("Submit BTC order").

## Layer 3 — ARIA role + filter({ hasText })

```ts
page.getByRole('tab').filter({ hasText: 'Buy' })
```

Substring match on `textContent`. Survives suffix variations:
- `Buy` matches both `Buy` and `Buy BTC`.
- Also matches `Buy with caution` (edge case!) — pick a more specific hasText if collisions exist.

**When to prefer this over exact name:** when the product shows the same tab/button in multiple contexts with contextual suffixes, and you want all of them.

## Layer 4 — Text + visible filter

```ts
page.getByText('Description', { exact: true }).filter({ visible: true }).first()
```

The `.filter({ visible: true })` restricts to elements that actually render on screen (bounding box non-zero, not `display: none`). Without it, duplicate matches often come back — React likes to render the same component twice (header + sheet, for example) with one hidden.

**`.first()` vs `.last()`:** when multiple nested elements share text (e.g., a `<div>` containing a `<span>` with the same text), `.first()` gets the outermost (parent), `.last()` gets the innermost (deepest). The innermost is usually the actual clickable target; the outermost is a layout wrapper.

## Layer 5 — CSS attribute selectors

```ts
page.getByRole('main').locator('input[inputmode="decimal"]:not([disabled])')
```

Use when:
- Elements have no accessible name (unlabelled inputs — common in money UIs).
- The filter must check live attribute state (disabled, aria-expanded).

`:not([disabled])` beats a manual `isDisabled()` loop because the CSS is RE-EVALUATED on each use. The locator stays correctly filtered even if the SPA toggles `disabled` between a probe and an action.

**Antipattern:**

```ts
// BAD — isDisabled() is a one-shot read; the result goes stale.
for (let i = 0; i < count; i++) {
  const nth = inputs.nth(i);
  if (await nth.isDisabled()) continue;
  if (enabledSeen === n) return nth;
  enabledSeen++;
}
```

Between the `isDisabled()` and the caller's `.fill()`, React may enable the input OR another re-render may shift indices.

**Right way:**

```ts
// GOOD — :not([disabled]) is part of the locator and re-evaluated at .fill() time.
const enabled = page.getByRole('main').locator('input[inputmode="decimal"]:not([disabled])');
return enabled.nth(n);
```

## Layer 6 — Text regex + visible

```ts
page.getByText(/Buy|Purchase/i).filter({ visible: true }).first()
```

Flexible for multi-language UIs or when the exact label is uncertain. ALWAYS pair with `.filter({ visible: true })` to avoid hidden duplicates.

**Watch out for**: regex that matches too much. `/BTC/` also matches "BTC_USDT", "BTCUSDT", and "WBTC". Use word boundaries where possible: `/\bBTC\b/`.

## Layer 7 — DOM walk in evaluate()

Last resort for icon-only buttons with no accessible name. Common for notification bells, settings gears, and other header icons.

```ts
const handle = await page.evaluateHandle(() => {
  const header = document.querySelector('header, nav');
  const buttons = Array.from(header?.querySelectorAll('button') ?? []);
  for (const b of buttons) {
    if (!b.querySelector('svg')) continue;
    const r = b.getBoundingClientRect();
    if (r.width > 0 && r.y < 120 && r.x > window.innerWidth / 2) {
      // Top-right icon button — most likely the notification bell.
      return b;
    }
  }
  return null;
});
```

This is brittle (position-based) but sometimes it's the only option. Document WHY the DOM walk is needed and add clear fallback behaviour.

## Playwright strict mode and `.first()` / `.last()`

By default, locator methods like `.click()` throw if the locator matches multiple elements. That's STRICT MODE and it's a friend — it signals when a selector is too broad.

`.first()` and `.last()` disable strict mode for that call. Use sparingly. Each use means "I don't care which one" and should have a comment explaining why.

**Pattern:** when duplicates exist by design (header + mobile menu versions of the same button), `.filter({ visible: true }).first()` is the correct pattern — it narrows to the visible instance first.

## Cross-check: what Playwright actually SEES

Use `page.locator(selector).all()` to enumerate matches during debugging:

```ts
const all = await page.getByRole('tab', { name: 'Buy' }).all();
console.log(all.length, 'matches');
for (const el of all) {
  console.log(await el.textContent(), await el.isVisible(), await el.getAttribute('data-state'));
}
```

Or via Playwright MCP's `browser_find` tool — it enumerates ARIA tree matches with context.

## When selectors go stale

Signs a selector needs updating:
- Test was green, now red with "element not found" — likely a label/role change.
- Test was green, now red with "actionability timeout" — overlay added or CSS change.
- `.first()` grabbed the wrong element after a redesign — multiple matches now.

**Fix process:**
1. Re-recon live. Don't guess.
2. Find the most stable attribute available (prefer data-testid/data-label if added).
3. Update the POM (not the spec). Specs should never contain raw selectors.
4. Add a date-stamped comment in the POM: "verified live YYYY-MM-DD".

## Accessibility bonus

Stable selectors often correlate with good a11y. If a button lacks an accessible name, it's both un-testable AND un-usable to screen readers. File the a11y bug AND work around it in the POM.
