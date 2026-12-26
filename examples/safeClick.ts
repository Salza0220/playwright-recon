import type { Locator } from '@playwright/test';

/**
 * Click escalator that covers overlay-intercepted targets AND Radix-style
 * triggers that listen for `pointerdown` instead of `click`.
 *
 * Escalation order:
 *   1. Normal `.click()` — happy path with full actionability.
 *   2. Fire the pointerdown → mousedown → mouseup → click sequence via
 *      `dispatchEvent()` — bypasses hit-testing entirely.
 *
 * Does NOT use `{ force: true }` as an intermediate step. Force-click
 * silently succeeds on overlay-intercepted elements (pointer event routes
 * to the occluder; React `onClick` never fires), masking the real problem
 * and preventing the dispatchEvent fallback from reaching the target.
 *
 * For text inputs occluded by overlays/headers, prefer:
 *   await input.evaluate((el) => (el as HTMLInputElement).focus());
 *   await page.keyboard.type(value, { delay: 80 });
 */
export async function safeClick(target: Locator, timeoutMs = 5_000): Promise<void> {
  await target.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => void 0);
  try {
    await target.click({ timeout: timeoutMs });
    return;
  } catch {
    // Fall through to dispatchEvent chain.
  }
  // Cover Radix Select (pointerdown) + Vaul drawer (click) + native buttons.
  await target.dispatchEvent('pointerdown').catch(() => void 0);
  await target.dispatchEvent('mousedown').catch(() => void 0);
  await target.dispatchEvent('mouseup').catch(() => void 0);
  await target.dispatchEvent('click');
}

/**
 * Focus-then-type for inputs occluded by overlays or sticky headers.
 * Uses `evaluate(el => el.focus())` to bypass hit-testing, then
 * `keyboard.type()` with a small per-keystroke delay so SPA validation
 * fires between keystrokes (prevents silent above-balance clamping).
 */
export async function focusAndType(
  input: Locator,
  value: string,
  perKeyDelayMs = 80,
): Promise<void> {
  await input.evaluate((el) => (el as HTMLInputElement).focus());
  const page = input.page();
  await page.keyboard.type(value, { delay: perKeyDelayMs });
}
