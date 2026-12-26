# Click escalation — deep dive

The single biggest mistake in Playwright SPA testing is treating `.click()` as a solved problem. It isn't. Different UI libraries listen to different events, different overlays intercept pointers differently, and `force: true` is a trap.

## How `.click()` actually works in Playwright

Playwright's default `.click()` does FOUR things in order:

1. **Wait for actionability**: visible, enabled, stable (not animating), receives events (pointer hit-test passes).
2. **Scroll into view** if the target is off-screen.
3. **Compute coordinates**: centre of the target's bounding box by default.
4. **Dispatch events**: `pointermove → pointerdown → mousedown → pointerup → mouseup → click`.

If step 1 fails, the click retries. Default timeout is 30s (project-configurable). The retries look like this in the error log:

```
- waiting for element to be visible, enabled and stable
  - element is visible, enabled and stable
  - scrolling into view if needed
  - done scrolling
  - <p class="...">...</p> from <div>...</div> subtree intercepts pointer events
- retrying click action
```

The last-but-one line is the clue: Playwright is saying EXACTLY which element intercepted the hit-test. Read it.

## `force: true` — why it's a trap

`click({ force: true })` **skips step 1** (actionability). It still does steps 2-4. The pointer events dispatch at the centre coords, where another element is hit-testing first.

What happens:
- Playwright reports success (no actionability error thrown).
- The browser routes the pointer event to whatever element is actually at those coordinates (the overlay, not the target).
- The target's React `onClick` **never fires**.
- Downstream state checks (waitFor on opened overlay, etc.) fail, but the error points to the DOWNSTREAM check, not the silent click.

**Debugging symptom**: "my click succeeds but nothing changes". The force-click succeeded from Playwright's POV but was intercepted by a cover.

**Fix**: never use `force: true` as a fallback in a generic `safeClick` helper. Keep force for narrow cases where you KNOW the actionability check is wrong (e.g., element is `display: contents` and Playwright refuses, but the click will route correctly).

## `dispatchEvent('click')` — the real escape hatch

`locator.dispatchEvent(type)` creates a synthetic event and dispatches it directly on the target node via `element.dispatchEvent(new MouseEvent(type))`. No pointer coordinates, no hit-testing, no overlay interference.

Caveats:
- **It's not a "trusted" event.** `event.isTrusted === false`. Some React handlers check this (rare).
- **It only fires the ONE event type requested.** `click` only, not the full pointerdown→mouseup→click sequence.
- **It bypasses browser defaults.** A form submit button's dispatched click won't submit the form the way a real click would.

For most React `onClick` handlers, dispatched click IS enough. For components that listen to earlier events in the sequence (Radix Select, native focus-on-mousedown behaviour), more is needed.

## Event listeners by UI library

| Library | Component | Primary listener | What triggers it |
|---|---|---|---|
| Radix UI | Select trigger | `onPointerDown` | `dispatchEvent('pointerdown')` opens dropdown |
| Radix UI | Dialog trigger | `onClick` | `dispatchEvent('click')` opens dialog |
| Radix UI | Tabs trigger | `onClick` | `dispatchEvent('click')` switches tab |
| Radix UI | Popover trigger | `onPointerDown` + `onClick` | Either works |
| Radix UI | DropdownMenu trigger | `onPointerDown` | `dispatchEvent('pointerdown')` opens menu |
| Vaul | Drawer trigger | `onClick` | `dispatchEvent('click')` opens drawer |
| shadcn/ui | Button (Radix-based) | Inherits Radix behaviour | Match component source |
| Headless UI | Menu button | `onClick` | `dispatchEvent('click')` works |
| Native `<button>` | — | `onclick` attribute + DOM listeners | `dispatchEvent('click')` + `element.click()` both work |
| Native `<a>` | — | `onclick` listeners + navigation | `element.click()` triggers navigation; `dispatchEvent('click')` fires handler without navigation |

**When in doubt, fire the full sequence**: `pointerdown → mousedown → mouseup → click`. This covers every component family listed above.

## The input-focus special case

For text inputs covered by sticky headers / overlays, click is the wrong tool entirely. Use **focus**:

```ts
await input.evaluate((el) => (el as HTMLInputElement).focus());
await page.keyboard.type('whatever', { delay: 80 });
```

Why this works:
- `.focus()` is a direct DOM method. It doesn't involve hit-testing.
- Once focused, `page.keyboard.type()` routes keystrokes to the focused element regardless of what's visually on top.
- React controlled inputs respond to input events the same way they would from a real keyboard.

For React-controlled inputs that need SPA validation to fire per-keystroke (e.g., above-balance clamping), use `pressSequentially`:

```ts
await input.pressSequentially('100', { delay: 80 });
```

This types character by character WITH keyboard events at each step, giving React time to react.

## When all dispatching fails

Rare. If even `dispatchEvent('click')` on a native `<button>` doesn't trigger the onClick handler, try:

```ts
// Most-trusted native click — HTMLElement.click() is a DOM method
// that triggers a REAL click event with isTrusted=true in most browsers.
await target.evaluate((el: HTMLElement) => el.click());
```

This calls `HTMLElement.click()` via the browser's real click code path.

## Actionability check reads

Playwright's retry log tells you exactly why click fails:

- `element is not visible` → ancestor display:none, or element outside viewport with no scroll parent
- `element is not stable` → animating (transform, opacity transition) in flight
- `element is not enabled` → `[disabled]` attribute
- `<other element> intercepts pointer events` → overlay blocking hit-test; element is at the target's coords

For each, the fix is different:
- Not visible: check CSS of ancestors; use `evaluate(focus)` for inputs
- Not stable: `waitForTimeout(400)` after whatever triggered the animation
- Not enabled: wait for the SPA to enable (poll on `.isEnabled()`)
- Intercepts: dismiss the overlay OR `dispatchEvent`

## Mobile touch vs mouse events

On mobile viewports (Chromium with `isMobile: true`), Playwright emits touch events INSTEAD of mouse events for `.click()`. Some components listen only to mouse events and ignore touch — or vice versa.

If `.click()` works on desktop but fails on mobile viewport:
- Try `page.touchscreen.tap(x, y)` with explicit coordinates.
- Or `dispatchEvent('click')` which fires regardless of pointer type.
- Or check whether the component's handler is `onPointerDown` (works on both touch + mouse) vs `onMouseDown` (mouse only).

## Verifying the click had an effect

After clicking, don't just move to the next step — verify. Many components change `data-state`, `aria-expanded`, or `aria-selected` on activation:

```ts
await safeClick(trigger);
await expect(trigger).toHaveAttribute('aria-expanded', 'true', { timeout: 5_000 });
```

If this fails, the click didn't trigger the handler — escalate the click method or check the retry log for an occluder.
