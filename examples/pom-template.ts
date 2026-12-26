import { expect, type Locator, type Page } from '@playwright/test';

/**
 * POM template with:
 *   - Idempotent goto() that dismisses promo dialogs + onboarding tours.
 *   - Stable readiness anchor that works for guest AND authenticated views.
 *   - Viewport-aware helpers.
 *   - No submit/place/confirm methods (real-money / destructive flow safety).
 *
 * Adapt each marked section to your product.
 */
export class ExamplePage {
  private readonly url: string;

  constructor(private readonly page: Page, private readonly path: string = '/some/route') {
    this.url = this.path;
  }

  async goto(): Promise<void> {
    await this.page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await this.dismissPromoDialog();
    await this.dismissOnboarding();
    await this.expectLoaded();
  }

  // Pick a signal that renders in BOTH guest and authenticated views.
  // Example: a tab label. Bad: a "Welcome, {user}" heading.
  async expectLoaded(): Promise<void> {
    await expect(this.readinessAnchor()).toBeVisible({ timeout: 15_000 });
  }

  private readinessAnchor(): Locator {
    // Adapt to your product. Something stable that appears quickly.
    return this.page.getByRole('tab', { name: 'Overview', exact: true });
  }

  // Idempotent — safe to call when the dialog isn't present.
  async dismissPromoDialog(): Promise<void> {
    const dialog = this.page.getByRole('dialog').first();
    if (!(await dialog.isVisible({ timeout: 1_500 }).catch(() => false))) return;
    const later = dialog.getByRole('button', { name: /later|skip|not now|close/i }).first();
    if (await later.isVisible({ timeout: 1_000 }).catch(() => false)) {
      await later.click().catch(() => void 0);
      return;
    }
    await this.page.keyboard.press('Escape').catch(() => void 0);
  }

  // Idempotent — proactively sets common tour-seen flags, then falls back
  // to clicking a Close button, then Escape.
  async dismissOnboarding(): Promise<void> {
    await this.page.evaluate(() => {
      try {
        for (const k of [
          'tour-seen',
          'driver-done',
          'hopscotch.state',
          'intro-seen',
          'onboarding-seen',
        ]) {
          localStorage.setItem(k, '1');
        }
      } catch {
        // localStorage may be unavailable in some contexts.
      }
    }).catch(() => void 0);

    const close = this.page.getByRole('button', {
      name: /^(close|dismiss|skip|got it)$/i,
    }).first();
    if (await close.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await close.click({ timeout: 2_000 }).catch(async () => {
        await close.dispatchEvent('click').catch(() => void 0);
      });
    }
  }

  // Viewport-aware tab click.
  async clickTab(name: string): Promise<void> {
    const isMobile = (this.page.viewportSize()?.width ?? 1280) < 1024;
    if (isMobile) {
      // Mobile often nests view tabs inside an outer "trade/chart" tab.
      // Adapt the outer-tab name to your product.
      const outer = this.page.getByRole('tab').filter({ hasText: /outer tab name/i }).first();
      if (await outer.isVisible({ timeout: 1_000 }).catch(() => false)) {
        await outer.click();
        await this.page.waitForTimeout(400);
      }
    }
    await this.page.getByRole('tab')
      .filter({ hasText: name })
      .filter({ visible: true })
      .first()
      .click();
  }

  // Example data read with scope → main → body fallback.
  async rowCount(scope?: Locator): Promise<number> {
    const scoped = scope
      ? await scope.getByRole('row').count().catch(() => 0)
      : 0;
    if (scoped > 0) return Math.max(0, scoped - 1);
    const mainCount = await this.page.getByRole('main').getByRole('row').count().catch(() => 0);
    if (mainCount > 0) return Math.max(0, mainCount - 1);
    const anyCount = await this.page.getByRole('row').count().catch(() => 0);
    return Math.max(0, anyCount - 1);
  }

  // NOTE: No `submit()`, `place()`, `confirm()` methods on this POM.
  // For destructive flows, keep the user interaction to read-only
  // state probes. Pair with installOrderPlacementGuard(page) as a
  // network-layer safety net.
  async submitIsDisabled(): Promise<boolean> {
    const btn = this.page.getByRole('button', { name: /submit/i }).first();
    return await btn.isDisabled().catch(() => true);
  }
}
