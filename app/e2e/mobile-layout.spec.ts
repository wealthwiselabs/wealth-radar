import { test, expect } from '@playwright/test';

// A page wider than the screen breaks the site header too: the sticky header is
// only as wide as the screen, so scrolling sideways leaves it covering part of
// the page with the rest of the nav stranded beside it.
const ROUTES = [
  ['/', 'Home'],
  ['/investments', 'Investments'],
  ['/investments/reserve', 'Reserve'],
  ['/net-worth', 'Net worth'],
  ['/accounts', 'Accounts'],
  ['/rules', 'Rules'],
] as const;

for (const width of [320, 375]) {
  test.describe(`${width}px wide`, () => {
    test.use({ viewport: { width, height: 812 }, isMobile: true, hasTouch: true });

    for (const [url, label] of ROUTES) {
      test(`${url} fits the screen and shows its own nav link`, async ({ page }) => {
        await page.goto(url);
        await page.waitForLoadState('networkidle');

        const current = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: label, exact: true });
        await expect(current).toHaveAttribute('aria-current', 'page');
        await expect(current).toBeInViewport({ ratio: 1 });

        // Two rows: logo and actions, then the nav on a single line.
        const header = await page.getByRole('banner').first().boundingBox();
        expect(header!.height).toBeLessThan(120);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      });
    }
  });
}
