import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const { chromium } = await import('playwright');

const BASE = process.env.CONTEXTDECK_URL ?? 'http://127.0.0.1:4310';
const OUT = process.env.QA_OUT ?? path.join(os.tmpdir(), 'contextdeck-qa-shots');

await fs.mkdir(OUT, { recursive: true });

const browser = await chromium.launch({ headless: true });
const errors = [];
const geometryFailures = [];

async function checkGeometry(page, label) {
  const res = await page.evaluate(() => {
    const issues = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 2) {
      issues.push(`Horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}`);
    }
    const headings = document.querySelectorAll('h1, h2, h3');
    for (const h of headings) {
      const r = h.getBoundingClientRect();
      if (r.width > 0 && r.width < 85 && r.height > 75) {
        issues.push(`Crushed heading "${h.textContent?.trim().slice(0, 30)}": ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return issues;
  });
  for (const issue of res) geometryFailures.push(`[${label}] ${issue}`);
}

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console.error: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1');
  await page.waitForTimeout(300);

  await checkGeometry(page, 'desktop-1440-light-page1');
  await page.screenshot({ path: path.join(OUT, '01-page1-light.png'), fullPage: true });

  // Verify hover-expand Depth control
  const depthBtn = page.locator('button[aria-label^="Depth level"]');
  await depthBtn.hover();
  await page.waitForTimeout(150);
  const depth3Btn = page.locator('button', { hasText: '3 · Deep' });
  if (!(await depth3Btn.isVisible())) {
    geometryFailures.push('[depth] Hovering Depth icon did not reveal Depth options!');
  } else {
    await depth3Btn.click();
    await page.waitForTimeout(200);
    await checkGeometry(page, 'desktop-1440-depth3-deep');
    await depthBtn.hover();
    await page.waitForTimeout(100);
    await page.locator('button', { hasText: '2 · Detail' }).click();
    await page.waitForTimeout(150);
  }

  // Page 2 Learn
  await page.locator('nav[aria-label="Dossier pages"] button', { hasText: 'Learn' }).click();
  await page.waitForTimeout(400);
  await page.evaluate(() => window.scrollTo(0, 0));
  await checkGeometry(page, 'desktop-1440-light-page2');
  await page.screenshot({ path: path.join(OUT, '02-page2-learn.png'), fullPage: true });

  // Appearance popover outside-click + Tokyo Night 130%
  await page.locator('button[aria-label="Appearance settings"]').click();
  await page.waitForTimeout(150);
  await page.locator('button', { hasText: 'Tokyo Night' }).click();
  await page.locator('button', { hasText: '130%' }).click();
  await page.waitForTimeout(150);
  await page.mouse.click(720, 400);
  await page.waitForTimeout(150);
  if (await page.locator('button', { hasText: 'Tokyo Night' }).isVisible()) {
    geometryFailures.push('[popover] Appearance popover did not close on outside click!');
  }
  await checkGeometry(page, 'desktop-1440-dark-130-page2');
  await page.screenshot({ path: path.join(OUT, '03-page2-dark-130.png'), fullPage: true });

  // Mobile 390x844
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mCtx.newPage();
  mPage.on('pageerror', (e) => errors.push(`mobile pageerror: ${e.message}`));
  await mPage.goto(BASE, { waitUntil: 'domcontentloaded' });
  await mPage.waitForSelector('h1');
  await mPage.waitForTimeout(300);
  await checkGeometry(mPage, 'mobile-390-light-page1');
  await mPage.screenshot({ path: path.join(OUT, '04-mobile-390.png'), fullPage: false });

  await ctx.close();
  await mCtx.close();
} finally {
  await browser.close();
}

console.log(JSON.stringify({ errors, geometryFailures, outDir: OUT }, null, 2));
if (errors.length > 0 || geometryFailures.length > 0) {
  process.exit(1);
}
