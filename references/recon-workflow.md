# Recon workflow — step-by-step live DOM investigation

The single rule that saves the most time: **do NOT write a test before you've seen the page you're testing**. 5 minutes of live recon prevents hours of blind guessing.

## Tools

- **Playwright MCP** (`mcp__plugin_playwright_playwright__browser_*`) — scriptable browser to drive to any URL and inspect.
- **Chrome DevTools MCP** — when JS console output, performance traces, or advanced inspection are needed.
- **Playwright `codegen`** (`npx playwright codegen https://example.com`) — interactive recorder that emits suggested selectors as you click.
- **`curl`** — probe raw HTML routes, check status codes, test redirects without a browser.
- **Screenshot** — capture visual state at critical moments. Diff before/after.

## The recon loop

For each new spec or failing spec:

### Step 1 — visit as guest

```
browser_resize(1280, 800)           # desktop first
browser_navigate(url)
browser_snapshot()                  # ARIA tree of current page
```

Note what's visible. Is there an onboarding tour? A promo modal? A cookie banner? Dismiss anything blocking.

### Step 2 — enumerate candidate selectors

```ts
browser_evaluate(`() => {
  const candidates = Array.from(document.querySelectorAll('button, [role="tab"], [role="combobox"]'));
  return candidates
    .filter((el) => /expected text/i.test(el.textContent || ''))
    .map((el) => ({
      tag: el.tagName,
      role: el.getAttribute('role'),
      text: el.textContent?.trim(),
      testid: el.getAttribute('data-testid') || el.getAttribute('data-label'),
      ariaLabel: el.getAttribute('aria-label'),
      visible: el.getBoundingClientRect().width > 0,
      rect: \`\${el.getBoundingClientRect().x.toFixed(0)},\${el.getBoundingClientRect().y.toFixed(0)}\`,
    }));
}`)
```

Now every candidate is visible. Pick the one with:
1. A `data-testid` or `data-label` (best — team-stable).
2. OR an accessible name (role + name → use `getByRole`).
3. OR visible+unique text (use `getByText` + `filter({visible:true})`).

### Step 3 — try a native click

```
browser_click(role=button[name="..."])
```

Three possible outcomes:

**A — succeeds immediately:** write the test with `page.getByRole(...)`. Done.

**B — times out with "intercepts pointer events":** READ THE RETRY LOG. It tells you which element is covering yours. Investigation:

```ts
browser_evaluate(`() => {
  const r = document.querySelector('TARGET').getBoundingClientRect();
  const topAtCentre = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
  return {
    target: 'TARGET',
    topAtCentre: topAtCentre ? { tag: topAtCentre.tagName, class: topAtCentre.className } : 'none',
  };
}`)
```

If `topAtCentre` is not the target, that's the occluder. Dismiss it OR use `dispatchEvent` to click directly.

**C — click fires but nothing happens:** the element exists and received the event, but no handler responded. Check:
- Is it a Radix Select trigger? → listens for `pointerdown`, not click. Use `dispatchEvent('pointerdown')`.
- Is it a React controlled component? → may require pressing Enter instead of click.

### Step 4 — verify the EFFECT

After the click, probe for the expected state change:

```ts
browser_evaluate(`() => ({
  dialogOpen: !!document.querySelector('[role="dialog"]'),
  comboboxState: document.querySelector('[role="combobox"]')?.getAttribute('data-state'),
  overlayPresent: !!document.querySelector('.your-overlay-class'),
}))`)
```

If state didn't change, the click was intercepted / silently failed. Escalate the click method.

### Step 5 — check mobile

```
browser_resize(393, 852)
browser_navigate(url)                # re-navigate; some layouts only re-measure on nav
```

Repeat steps 2-4. Often mobile:
- Has DIFFERENT DOM structure (not just CSS).
- Shows an onboarding tour variant.
- Hides elements behind trigger buttons (search input, filter chips).
- Uses touch-oriented events (e.g., `touchend` instead of `click`).

### Step 6 — screenshot the final state

```
browser_take_screenshot(filename="step-X-after-action.png")
```

This is the source of truth. If the test later fails with "element not visible", compare the failing screenshot to this known-good one.

## Patterns for specific investigations

### "Why does this click time out?"

```ts
// Full diagnostics
browser_evaluate(`() => {
  const target = document.querySelector('TARGET_SELECTOR');
  if (!target) return 'NOT FOUND';
  const r = target.getBoundingClientRect();
  const topAtCentre = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
  const style = getComputedStyle(target);
  return {
    rect: \`\${r.width}x\${r.height}\`,
    visible: r.width > 0 && r.height > 0,
    pointerEvents: style.pointerEvents,
    display: style.display,
    opacity: style.opacity,
    topAtCentre: topAtCentre === target ? 'SELF' : \`\${topAtCentre.tagName}.\${topAtCentre.className?.toString().slice(0,40)}\`,
    disabled: target.disabled,
  };
}`)
```

Reads the full picture: dimensions, computed styles, hit-test result.

### "What's the accessible name of this button?"

```ts
browser_evaluate(`() => {
  const btn = document.querySelector('TARGET');
  // Mimics Playwright's name computation
  return {
    textContent: btn.textContent?.trim(),
    ariaLabel: btn.getAttribute('aria-label'),
    ariaLabelledBy: btn.getAttribute('aria-labelledby'),
    title: btn.getAttribute('title'),
    alt: btn.querySelector('img')?.getAttribute('alt'),
  };
}`)
```

This is what `getByRole({name})` matches against.

### "Does this element really exist in the DOM I think?"

```ts
// Count by multiple selectors
browser_evaluate(`() => ({
  byRole: document.querySelectorAll('[role="tab"]').length,
  byButton: document.querySelectorAll('button').length,
  byText: Array.from(document.querySelectorAll('*')).filter(el => el.textContent?.trim() === 'TARGET_TEXT').length,
  byTestId: document.querySelectorAll('[data-testid="TARGET"]').length,
}))`)
```

If counts are high, your selector is too broad. If 0, the element doesn't exist (yet — might be behind a dialog).

### "Why is this input value blank after my fill?"

The SPA clamped it. Verify:

```ts
await input.fill('999999999');
const v = await input.inputValue();
console.log('after fill:', v);
```

If `v` is `"0"` or `""`, the SPA auto-reset. Switch to `pressSequentially` with slow delay.

### "Which stacking context is this in?"

```ts
browser_evaluate(`() => {
  let cur = document.querySelector('TARGET');
  const chain = [];
  while (cur && cur !== document.body) {
    const s = getComputedStyle(cur);
    if (s.position !== 'static' || s.zIndex !== 'auto' || s.opacity !== '1' || s.transform !== 'none') {
      chain.push({ tag: cur.tagName, position: s.position, zIndex: s.zIndex });
    }
    cur = cur.parentElement;
  }
  return chain;
}`)
```

Each positioned ancestor is a potential stacking boundary. If a target needs to be "on top" of another element, their closest shared ancestor + relative z-indices determine the paint order.

## Common layouts worth knowing

### Radix Dialog
- `[role="dialog"]` on the modal container
- `[role="dialog"][data-state="open"]` when visible
- Options render in a **Portal** — not scoped under dialog in DOM (use page-wide locators)

### Vaul Drawer (bottom sheet)
- `[role="dialog"]` with `data-vaul-drawer` attribute
- Content inside `[data-vaul-drawer-direction="bottom"]`
- `[data-state="open"]` when visible

### Radix Tabs
- `[role="tablist"]` container
- `[role="tab"][data-state="active"]` for active tab
- `[role="tabpanel"]` for the panel (may be hidden with `hidden` attr when not active)

### React Hook Form inputs
- Often uses `name="fieldName"` attribute
- Validation errors appear in a sibling with `role="alert"` or class like `error-message`
- `fill()` works; `pressSequentially` needed for per-keystroke validation

## Document your findings

When you find a non-obvious selector or workaround, add a dated comment in the POM:

```ts
// Recon'd 2026-12-21 on /explore/all at 393x852:
// the search input is hidden (0×0) until the trigger button is clicked.
// Trigger button accessible name is "Search coins" (also the input's placeholder).
const trigger = page.getByRole('button', { name: 'Search coins', exact: true });
```

Future-you will thank present-you. Six months from now, when the trigger moves to `data-testid="search-trigger"`, the comment tells you what was originally observed.

## Run order

Do recon in this order; stop as soon as enough is known:

1. **Guest view, desktop, no auth** — fastest, no session needed
2. **Guest view, mobile viewport** — catch layout differences
3. **Authenticated view** (if a test session exists) — catches login-gated UI
4. **Different account states** (empty vs populated) if business-critical

Don't do all 4 unless they're needed. Guest desktop is often enough.
