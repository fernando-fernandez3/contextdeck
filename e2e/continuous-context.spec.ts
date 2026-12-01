import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { test, expect } from '@playwright/test';
import { ContextDeckStore } from '../packages/core/dist/index.js';

test('continuous context at 390px: capture, persisted setting, correction, conflict, review and blocked jobs', async ({ browser }) => {
  test.setTimeout(120_000);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'continuous-browser-'));
  const home = path.join(root, 'home'); await fs.mkdir(home);
  const env = { ...process.env, HOME: home, CONTEXTDECK_HOME: path.join(home, '.contextdeck'), CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  const entry = path.resolve('packages/cli/dist/index.js');
  const cli = (...args: string[]) => execFileSync(process.execPath, [entry, ...args], { env, encoding: 'utf8' });
  cli('init', '--dir', root, '--title', 'Continuous context fixture');
  const store = new ContextDeckStore({ deckDir: path.join(root, '.contextdeck'), projectRoot: root, env });
  const port = await new Promise<number>(resolve => { const probe = net.createServer(); probe.listen(0, '127.0.0.1', () => { const port = (probe.address() as net.AddressInfo).port; probe.close(() => resolve(port)); }); });
  let server: ChildProcess | undefined;
  const stop = async () => {
    if (!server || server.exitCode !== null) return;
    await new Promise<void>(resolve => { const timer = setTimeout(() => { server?.kill('SIGKILL'); }, 5000); server!.once('exit', () => { clearTimeout(timer); resolve(); }); server!.kill('SIGTERM'); });
  };
  const start = async () => new Promise<string>((resolve, reject) => {
    server = spawn(process.execPath, [entry, 'serve', '--dir', root, '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = ''; const timer = setTimeout(() => reject(new Error(err || 'Server startup timeout')), 15000);
    server.stdout!.on('data', data => { out += data; const match = out.match(/Launch URL\s*:\s*(http:\/\/\S+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
    server.stderr!.on('data', data => { err += data; });
    server.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${err}`)); });
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }); const page = await context.newPage();
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  const screenshots = process.env.CONTEXTDECK_SCREENSHOT_DIR;
  const shot = async (name: string) => { if (screenshots) { await fs.mkdir(screenshots, { recursive: true }); await page.screenshot({ path: path.join(screenshots, `continuous-${name}-390.png`), fullPage: true }); } expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); };
  const LENS_LABEL: Record<string, string> = {
    brief: 'Board',
    sessions: 'Sessions',
    catchup: 'Catch up',
    decisions: 'Architecture & Decisions',
    tasks: 'Tasks',
    media: 'Media & Mastery',
  };
  const lens = async (id: string) => {
    await page.locator('button[aria-label="More actions"]').click();
    await page.getByRole('button', { name: LENS_LABEL[id] ?? id, exact: true }).click();
  };
  try {
    await page.goto(await start()); await expect(page.locator('header')).toBeVisible();
    await lens('sessions'); const toggle = page.getByLabel('Automatically accept captured decisions');
    await expect(toggle).toBeChecked(); await toggle.uncheck(); await expect.poll(async () => (await store.readBoardConfig('main')).automaticallyAcceptCapturedDecisions).toBe(false);
    await stop(); await page.goto(await start()); await lens('sessions'); await expect(toggle).not.toBeChecked(); await shot('setting-persisted');
    await lens('catchup');
    const capture = async (text: string) => { await page.getByLabel('Capture a decision or open question').fill(text); await page.getByRole('button', { name: 'Capture', exact: true }).click(); await expect(page.getByLabel('Capture a decision or open question')).toHaveValue(''); };
    await capture('Use Amber for messaging.');
    await page.getByRole('button', { name: 'Use Amber for messaging', exact: true }).click();
    const drawer = page.locator('[data-cd-region="decision-detail-drawer"]');
    await expect(drawer).toContainText('proposed'); await expect(drawer).toContainText('Captured from human');
    await drawer.getByRole('button', { name: 'Reject decision' }).click(); await expect(drawer).toContainText('rejected'); await shot('rejected');
    await drawer.getByRole('button', { name: 'Undo last decision change' }).click(); await expect(drawer.getByRole('button', { name: 'Accept Decision' })).toBeVisible();
    await drawer.getByRole('button', { name: 'Accept Decision' }).click(); await expect(drawer).toContainText('accepted'); await shot('accepted-evidence');
    await drawer.getByLabel('Correct decision').fill('Use Amber for durable messaging');
    await drawer.getByRole('button', { name: 'Save correction' }).click();
    await expect(drawer.getByRole('heading', { name: 'Use Amber for durable messaging', exact: true })).toBeVisible();
    await expect(drawer.getByLabel('Correct decision')).toHaveValue('Use Amber for durable messaging');
    await shot('corrected');
    await drawer.getByRole('button', { name: 'Undo last decision change' }).click();
    await expect(drawer.getByLabel('Correct decision')).toHaveValue('Use Amber for messaging');
    await page.getByRole('button', { name: 'Close drawer' }).click();
    await lens('sessions'); await toggle.check(); await expect(toggle).toBeChecked(); await lens('catchup');
    await capture('Which database should we use?'); await expect(page.getByRole('heading', { name: 'Open questions' })).toBeVisible();
    const a = (await store.ingestHumanText('main', 'browser-fixture-a', 'Use SQLite.')).decisions[0];
    const diagram = await store.upsertDiagram('main', { title: 'Storage coverage fixture', kind: 'mermaid', content: 'graph TD; A-->B', basedOnDecisions: [a.id] });
    await page.reload(); await lens('catchup');
    const review = page.locator(`[data-artifact-review="${diagram.id}"]`); await expect(review).toContainText('Needs review'); await shot('needs-review-question');
    const b = (await store.ingestHumanText('main', 'browser-fixture-b', 'Use Postgres instead of SQLite.')).decisions[0];
    await store.ingestHumanText('main', 'browser-fixture-c', 'Use MySQL instead of SQLite.');
    const job = (await store.createRefreshJob('main', { artifactType: 'diagram', artifactId: diagram.id })).job;
    await store.blockJob('main', job.id, 'Needs setup: configure a trusted diagram handler.');
    await page.reload(); await lens('catchup'); await expect(review).toContainText('Outdated'); await shot('outdated');
    await page.getByRole('button', { name: 'Use MySQL', exact: true }).click(); await expect(drawer).toContainText('Conflicts with accepted decisions'); await shot('conflict');
    await page.getByRole('button', { name: 'Close drawer' }).click();
    await page.getByLabel('Resolution decision for Which database should we use?').fill(b.id); await page.getByRole('button', { name: 'Resolve question' }).click(); await expect(page.locator('main')).toContainText(`Resolved by ${b.id}`);
    await page.getByRole('button', { name: 'Mark caught up' }).click(); await expect(review).toContainText('Outdated');
    await lens('sessions'); await expect(page.locator('main')).toContainText('Needs setup: configure a trusted diagram handler.'); await shot('blocked');
    await lens('catchup');
    await review.getByRole('button', { name: 'Queue refresh', exact: true }).click();
    await expect.poll(async () => (await store.getJob('main', job.id))?.status).toBe('queued');
    await page.getByRole('button', { name: 'Mark caught up' }).click();
    await lens('decisions'); await page.getByRole('button', { name: /^Decisions \(/ }).click();
    await page.locator('[data-cd-region="decision-ledger-drawer"]').getByText('Use Postgres', { exact: true }).click();
    await drawer.getByRole('button', { name: 'Undo last decision change' }).click();
    await expect(drawer).toContainText('rejected');
    await page.getByRole('button', { name: 'Close drawer' }).click(); await lens('catchup');
    await expect(page.getByRole('button', { name: 'Use SQLite', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use Postgres', exact: true })).toBeVisible();
    await expect(review).toContainText('Needs review'); await shot('restored-graph');
    expect(errors).toEqual([]);
  } finally { await context.close(); await stop(); await fs.rm(root, { recursive: true, force: true }); }
});
