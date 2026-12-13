const { test, expect } = require('@playwright/test');

const TOKEN = process.env.PORTAL_QA_TOKEN;
const BASE_URL = process.env.PORTAL_QA_BASE_URL || 'http://127.0.0.1:4390';

if (!TOKEN) {
  console.log('Skipping mobile viewport tests: PORTAL_QA_TOKEN not set');
  test.describe.skip('Mobile viewport (390x844) - skipped (no token)', () => {
    test('skipped', () => {});
  });
} else {
  test.describe('Mobile viewport (390x844)', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test.beforeEach(async ({ page }) => {
      await page.goto(`${BASE_URL}/?token=${encodeURIComponent(TOKEN)}`, { waitUntil: 'networkidle' });
    });

    test('token banner is hidden after token stored', async ({ page }) => {
      const banner = page.locator('#token-banner');
      await expect(banner).toBeHidden();
    });

    test('dashboard loads and shows reel cards', async ({ page }) => {
      await page.waitForSelector('.reel-grid', { timeout: 10000 });
      
      const cards = page.locator('.reel-card');
      await expect(cards.first()).toBeVisible();
      
      const count = await cards.count();
      expect(count).toBeGreaterThan(0);
    });

    test('nav links are visible and tappable', async ({ page }) => {
      const navLinks = page.locator('.site-nav .nav-link');
      await expect(navLinks).toHaveCount(5);
      
      for (const link of await navLinks.all()) {
        const box = await link.boundingBox();
        expect(box).not.toBeNull();
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
        expect(box.y + box.height).toBeLessThanOrEqual(844);
      }
    });

    test('reel card tap navigates to detail view', async ({ page }) => {
      await page.waitForSelector('.reel-card', { timeout: 10000 });
      
      const firstCard = page.locator('.reel-card').first();
      const cardId = await firstCard.getAttribute('data-reel-id');
      expect(cardId).toBeTruthy();
      
      await firstCard.tap();
      
      await expect(page).toHaveURL(new RegExp(`#/reel/${encodeURIComponent(cardId)}`));
    });

    test('detail view publish panel buttons exist and are tappable', async ({ page }) => {
      await page.waitForSelector('.reel-card', { timeout: 10000 });
      
      const firstCard = page.locator('.reel-card').first();
      const cardId = await firstCard.getAttribute('data-reel-id');
      
      await page.goto(`${BASE_URL}/?token=${encodeURIComponent(TOKEN)}#/reel/${encodeURIComponent(cardId)}`, { waitUntil: 'networkidle' });
      
      const publishPanel = page.locator('.publish-panel');
      await expect(publishPanel).toBeVisible();
      
      // Check approve button exists and is tappable (min 44x44)
      const approveBtn = page.locator('button:has-text("Approve")').first();
      await expect(approveBtn).toBeVisible();
      
      const box = await approveBtn.boundingBox();
      expect(box).not.toBeNull();
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    });

    test('feedback form is visible and usable', async ({ page }) => {
      await page.waitForSelector('.reel-card', { timeout: 10000 });
      
      const firstCard = page.locator('.reel-card').first();
      const cardId = await firstCard.getAttribute('data-reel-id');
      
      await page.goto(`${BASE_URL}/?token=${encodeURIComponent(TOKEN)}#/reel/${encodeURIComponent(cardId)}`, { waitUntil: 'networkidle' });
      
      const feedbackForm = page.locator('.feedback-form');
      if (await feedbackForm.isVisible()) {
        const stars = page.locator('.star');
        await expect(stars.first()).toBeVisible();
        
        const starBox = await stars.first().boundingBox();
        expect(starBox).not.toBeNull();
        expect(starBox.width).toBeGreaterThanOrEqual(36);
        expect(starBox.height).toBeGreaterThanOrEqual(36);
      }
    });

    test('token persists in sessionStorage after navigation', async ({ page }) => {
      await page.waitForSelector('.reel-card', { timeout: 10000 });
      
      const firstCard = page.locator('.reel-card').first();
      const cardId = await firstCard.getAttribute('data-reel-id');
      
      await page.goto(`${BASE_URL}/?token=${encodeURIComponent(TOKEN)}#/reel/${encodeURIComponent(cardId)}`, { waitUntil: 'networkidle' });
      await page.goto(`${BASE_URL}/?token=${encodeURIComponent(TOKEN)}#/`, { waitUntil: 'networkidle' });
      
      const storedToken = await page.evaluate(() => sessionStorage.getItem('reelit.portal.token'));
      expect(storedToken).toBe(TOKEN);
    });

    test('approve flow sends POST with token in x-portal-token header', async ({ page }) => {
      await page.waitForSelector('.reel-card', { timeout: 10000 });
      
      // Use the first reel and check if approve is available
      const firstCard = page.locator('.reel-card').first();
      const cardId = await firstCard.getAttribute('data-reel-id');
      
      await page.goto(`${BASE_URL}/?token=${encodeURIComponent(TOKEN)}#/reel/${encodeURIComponent(cardId)}`, { waitUntil: 'networkidle' });
      
      // Check if approve button is visible and enabled
      const approveBtn = page.locator('button:has-text("Approve")').first();
      const isApproved = await approveBtn.isDisabled();
      
      if (isApproved) {
        test.skip(true, 'First reel is already approved, skipping approve flow test');
        return;
      }
      
      let capturedHeaders = null;
      page.on('request', request => {
        if (request.url().includes('/api/reels/') && request.url().includes('/approve') && request.method() === 'POST') {
          capturedHeaders = request.headers();
        }
      });
      
      // Click "Approve reel" to open form
      if (await approveBtn.isVisible({ timeout: 2000 })) {
        await approveBtn.tap();
        await page.waitForTimeout(500);
        
        // Now click "Confirm approve"
        const confirmBtn = page.locator('button:has-text("Confirm approve")').first();
        if (await confirmBtn.isVisible({ timeout: 2000 })) {
          await confirmBtn.tap();
          await page.waitForTimeout(1000);
          
          expect(capturedHeaders).not.toBeNull();
          expect(capturedHeaders['x-portal-token']).toBe(TOKEN);
        }
      }
    });

    test('error banner shows meaningful message on token failure', async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const freshPage = await context.newPage();
      
      await freshPage.goto(`${BASE_URL}/`, { waitUntil: 'networkidle' });
      
      const banner = freshPage.locator('#token-banner');
      await expect(banner).toBeVisible();
      await expect(banner).toContainText('Token missing');
      await expect(freshPage.locator('#token-entry')).toBeVisible();
      await expect(freshPage.locator('#token-input')).toBeVisible();
      await expect(freshPage.locator('#token-submit')).toBeVisible();
      
      await context.close();
    });
  });
}