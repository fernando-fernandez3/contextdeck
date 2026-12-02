import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { test, expect, type Page } from '@playwright/test';
import { ContextDeckStore } from '../packages/core/dist/index.js';

/**
 * Element-level geometry invariant: catches card/chip overflow and squished vertical headings
 * that page-level scrollWidth checks miss (e.g. Depth 2 Brief chip clipping, 390px header crush).
 */
async function assertCleanGeometry(page: Page, contextLabel: string) {
  const issues = await page.evaluate(() => {
    const problems: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      problems.push(
        `Page horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${window.innerWidth}`,
      );
    }

    // Check every visible heading isn't crushed into a narrow vertical sliver
    for (const h of Array.from(document.querySelectorAll('main h1, main h2, main h3, aside h2, aside h3'))) {
      const rect = h.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const text = (h.textContent ?? '').trim();
      if (text.length > 10 && rect.width < 85 && rect.height > 65) {
        problems.push(
          `Heading crushed vertically (${Math.round(rect.width)}x${Math.round(rect.height)}px): "${text.slice(0, 40)}"`,
        );
      }
    }

    // Check interactive elements inside cards don't overflow outside their containing card
    for (const card of Array.from(document.querySelectorAll('main .cd-card'))) {
      const cardRect = card.getBoundingClientRect();
      if (cardRect.width === 0 || cardRect.height === 0) continue;
      // Skip horizontally scrollable containers intentionally scrolling
      const cardStyle = getComputedStyle(card);
      if (cardStyle.overflowX === 'auto' || cardStyle.overflowX === 'scroll') continue;

      for (const child of Array.from(card.querySelectorAll('button, a'))) {
        if (child.closest('.overflow-x-auto, .overflow-auto, .react-flow')) continue;
        const r = child.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > cardRect.right + 4) {
          problems.push(
            `Child overflows card right edge by ${Math.round(r.right - cardRect.right)}px: "${(child.textContent ?? '').trim().slice(0, 45)}"`,
          );
        }
      }
    }

    return problems;
  });

  expect(issues, `Geometry issues on ${contextLabel}`).toEqual([]);
}

test('UX invariants on realistic stress board: geometry, canvas popovers, font scaling, routing & honest status', async ({
  browser,
}) => {
  test.setTimeout(120_000);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextdeck-ux-invariants-'));
  const home = path.join(root, 'home');
  await fs.mkdir(home);
  const env = {
    ...process.env,
    HOME: home,
    CONTEXTDECK_HOME: path.join(home, '.contextdeck'),
    CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  };
  const entry = path.resolve('packages/cli/dist/index.js');
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, [entry, ...args], { env, encoding: 'utf8' });

  cli(
    'init',
    '--dir',
    root,
    '--title',
    'MacBook Pro M5 Pro Setup & /idea-to-video Pipeline',
  );

  const store = new ContextDeckStore({
    deckDir: path.join(root, '.contextdeck'),
    projectRoot: root,
    env,
  });

  // Seed realistic stress fixture with long titles, multi-chip sections, behind antigravity session,
  // repeated history events, and rich media/quizzes.
  await store.updateBoardConfig('main', {
    description:
      'Live dogfood board capturing the M5 Pro terminal upgrade, local Kokoro /idea-to-video skill, real decision supersession, and narrated explainer video.',
  });

  const dec1 = await store.recordDecision('main', {
    title: 'Oh My Zsh + fzf-tab + Starship + Tokyo Night iTerm2 + Git Delta',
    summary:
      'Full arm64 terminal stack booting in 0.09s with fuzzy Tab previews, inline history autosuggestions, JetBrainsMono Nerd Font, Natural Text Editing, and delta diffs.',
    rationale: 'Verified 0.09s cold login zsh startup with clean subshell guards.',
    status: 'accepted',
  });
  const dec2 = await store.recordDecision('main', {
    title: 'Local /idea-to-video Pipeline with motion-graphics-skills + Kokoro ONNX',
    summary:
      'Installed all 15 motion-graphics playbooks + local Kokoro ONNX v1.0 + headless Chrome CDP renderer with mandatory mid-shot QA PNG inspection.',
    rationale: 'Zero paid TTS API keys needed for local explainer drafts.',
    status: 'accepted',
  });
  const dec3 = await store.recordDecision('main', {
    title: 'Audio Mix v1: Kokoro Voice + Procedural 55Hz/110Hz Sine Drone Bed',
    summary: 'Initial procedural ambient sine drone underneath Kokoro narration.',
    status: 'accepted',
  });
  const dec4 = await store.recordDecision('main', {
    title: 'Clean Voice-Only Default (Drop Synthetic Sine Drone)',
    summary:
      'Removed the continuous 55Hz/110Hz sine drone from narrate.py and remuxed the explainer with pure Kokoro voice.',
    rationale: 'Pure voice sounded cleaner on MacBook Pro speakers.',
    status: 'accepted',
    supersedes: dec3.id,
    expectedSupersedesVersion: dec3.version ?? 1,
  });

  // Register an active Antigravity session pinned to an earlier revision so "1 session behind" appears
  const sess = await store.registerSession('main', {
    title: 'M5 Pro Terminal Setup & /idea-to-video Build',
    harness: 'antigravity',
    summary: 'Configured terminal stack, Kokoro ONNX, and rendered explainer.',
    status: 'active',
  });

  // Add brief with 3 long decisions linked to a single section (stress-tests Depth 2 wrap!)
  await store.updateBrief(
    'main',
    [
      '# MacBook Pro M5 Pro Setup & /idea-to-video',
      '',
      '## What Is Shipped & Verified',
      `- Shell & Terminal (${dec1.id}): Oh My Zsh + fzf-tab + Starship + JetBrainsMono Nerd Font.`,
      `- /idea-to-video Skill (${dec2.id}): Local Kokoro ONNX v1.0 + Chrome CDP QA.`,
      `- Clean Voice Remux (${dec4.id} superseded ${dec3.id}): Dropped synthetic sine drone.`,
    ].join('\n'),
  );

  await store.upsertDiagram('main', {
    title: 'M5 Pro Terminal & /idea-to-video Architecture',
    kind: 'mermaid',
    content: 'flowchart LR\n  A[iTerm2] --> B[Oh My Zsh]\n  B --> C[Kokoro ONNX]\n  C --> D[ContextDeck]',
    basedOnDecisions: [dec1.id, dec2.id, dec4.id],
  });

  const cheatSheet = await store.addMedia('main', {
    title: 'M5 Pro Terminal & /idea-to-video Cheat Sheet',
    kind: 'doc',
    content: '# Cheat Sheet\n\n- `Tab`: fuzzy fzf-tab\n- `Ctrl+R`: shared history',
    basedOnDecisions: [dec1.id, dec2.id],
  });

  await store.createQuiz('main', {
    title: 'Mastery Check: M5 Pro Terminal & /idea-to-video',
    description: 'Verify keybindings and pipeline steps.',
    basedOnDecisions: [dec1.id],
    questions: [
      {
        id: 'q1',
        prompt: 'Which key opens fuzzy Tab completion?',
        type: 'multiple_choice',
        options: ['Tab', 'Esc'],
        correctIndex: 0,
        explanation: 'fzf-tab binds Tab.',
        relatedDecisionIds: [dec1.id],
      },
    ],
  });

  await store.upsertTask('main', {
    title: 'Enable Touch ID for sudo via /etc/pam.d/sudo_local',
    column: 'backlog',
    priority: 'medium',
    assignee: 'fernando',
    linkedDecisionIds: [dec1.id],
  });

  // Generate 3 consecutive identical events so Revision History grouping is exercised
  for (let i = 0; i < 3; i += 1) {
    await store.updateBrief(
      'main',
      `# MacBook Pro M5 Pro Setup & /idea-to-video\n\n## What Is Shipped & Verified\n- Shell & Terminal (${dec1.id}): Oh My Zsh + fzf-tab + Starship.\n- /idea-to-video Skill (${dec2.id}): Local Kokoro ONNX.\n- Clean Voice Remux (${dec4.id}): Pure Kokoro voice.\n`,
    );
  }

  // Session registered earlier is naturally behind the subsequent brief/artifact revisions.

  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const p = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(p));
    });
  });

  let server: ChildProcess | undefined;
  const stop = async () => {
    if (!server || server.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => server?.kill('SIGKILL'), 5000);
      server!.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      server!.kill('SIGTERM');
    });
  };
  const start = async () =>
    new Promise<string>((resolve, reject) => {
      server = spawn(process.execPath, [entry, 'serve', '--dir', root, '--port', String(port)], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => reject(new Error(err || 'Server startup timeout')), 15_000);
      server.stdout!.on('data', (data) => {
        out += data;
        const match = out.match(/Launch URL\s*:\s*(http:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      server.stderr!.on('data', (data) => {
        err += data;
      });
      server.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited ${code}: ${err}`));
      });
    });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await page.goto(await start(), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('main', { timeout: 10_000 });
    await expect(page.getByText('What Is Shipped & Verified')).toBeVisible();

    // 1. Board geometry across Depth 1, 2 (3 long chips!), and 3 at 1440px
    await assertCleanGeometry(page, 'Desktop Board Depth 1 (100%)');

    const depthToggle = page.getByRole('button', { name: /Depth Zoom:/i });
    await depthToggle.hover();
    await page.getByRole('button', { name: /2 · Detail/i }).click();
    await page.mouse.move(100, 300);
    await expect(page.getByRole('button', { name: /1 · Glance/i })).toHaveCount(0);
    await assertCleanGeometry(page, 'Desktop Board Depth 2 (3 chips wrap)');

    await depthToggle.hover();
    await page.getByRole('button', { name: /3 · Deep/i }).click();
    await page.mouse.move(100, 300);
    await expect(page.getByText(/Governing Decisions/i)).toBeVisible();
    await assertCleanGeometry(page, 'Desktop Board Depth 3 (Decisions + Embedded Kanban)');

    // 2. Font size scaling (130% Large) + Studio Paper light mode + persistence + zero overflow
    await page.getByRole('button', { name: /Change theme/i }).click();
    await page.getByRole('button', { name: '130%' }).click();
    await page.getByRole('button', { name: /Studio Paper/i }).click();
    const scaledMetrics = await page.evaluate(() => ({
      rootFont: getComputedStyle(document.documentElement).fontSize,
      storedFont: localStorage.getItem('contextdeck_font_size'),
      theme: document.documentElement.getAttribute('data-theme'),
    }));
    expect(scaledMetrics).toEqual({
      rootFont: '20.8px',
      storedFont: 'large',
      theme: 'studio-paper',
    });
    await assertCleanGeometry(page, 'Desktop Board Depth 3 (130% Light Mode)');

    // 3. Decision Drawer Blast Radius opens Reference Sheet directly (never dumps to hidden lens)
    await page.getByRole('button', { name: /Oh My Zsh \+ fzf-tab/i }).first().click();
    const decDrawer = page.locator('[data-cd-region="decision-detail-drawer"]');
    await expect(decDrawer).toBeVisible();
    await assertCleanGeometry(page, 'Decision Drawer (130% Light)');
    await decDrawer.getByRole('button', { name: new RegExp(cheatSheet.title, 'i') }).click();
    await expect(page.locator('[data-cd-region="reference-sheet-drawer"]')).toBeVisible();
    await expect(
      page.locator('[data-cd-region="reference-sheet-drawer"]').getByRole('button', { name: /Upload/i }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-cd-region="reference-sheet-drawer"]')).toHaveCount(0);

    // 4. Honest "1 session behind" status pill -> jumps to Sessions -> ReactFlow popover dismiss -> Mark done -> Synced
    await page.getByRole('button', { name: /1 session behind/i }).click();
    await page.waitForSelector('.react-flow__pane', { timeout: 10_000 });
    await assertCleanGeometry(page, 'Desktop Sessions (130% Light)');

    // Popover dismiss contract over ReactFlow canvas (catches mousedown stopPropagation trap!)
    await page.getByRole('button', { name: /Change theme/i }).click();
    await expect(page.getByText('LIGHT THEMES')).toBeVisible();
    await page.locator('.react-flow__pane').click({ position: { x: 420, y: 180 } });
    await expect(page.getByText('LIGHT THEMES')).toHaveCount(0);

    // Resolve behind session via 1-click "Mark done", return to Board -> pill must now say "Synced"
    await page.getByRole('button', { name: /Mark done/i }).click();
    await page.locator('aside[aria-label="Primary navigation"] button[data-lens="brief"]').click();
    await expect(page.getByText('Synced', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /session behind/i })).toHaveCount(0);

    // 5. Catch up: full untruncated summaries + non-silent Quick Capture feedback
    await page.locator('aside[aria-label="Primary navigation"] button[data-lens="catchup"]').click();
    await expect(page.getByText(/Natural Text Editing, and delta diffs\./)).toBeVisible();
    await assertCleanGeometry(page, 'Desktop Catch up (130% Light)');

    const captureInput = page.getByLabel('Capture a decision or open question');
    await captureInput.fill('hello world random note');
    await page.getByRole('button', { name: 'Capture', exact: true }).click();
    await expect(page.getByRole('status')).toContainText(/Nothing captured/i);

    await captureInput.fill('Use Redis for ephemeral session presence.');
    await page.getByRole('button', { name: 'Capture', exact: true }).click();
    await expect(page.getByRole('status')).toContainText(/Recorded decision/i);

    // 6. Revision History folds consecutive identical events (x3)
    await page.locator('aside[aria-label="Primary navigation"] button[aria-label="Revision History"]').click();
    const histDrawer = page.locator('[data-cd-region="history-drawer"]');
    await expect(histDrawer).toBeVisible();
    await expect(histDrawer).toContainText('×3');
    await page.keyboard.press('Escape');
    await expect(histDrawer).toHaveCount(0);

    // 7. Command Palette: zero fake "C" shortcut badge + Context Pack closes on Escape
    await page.locator('aside[aria-label="Primary navigation"] button[aria-label="Search (Cmd+K)"]').click();
    const palette = page.locator('[data-cd-palette="true"]');
    await expect(palette.locator('kbd', { hasText: /^C$/ })).toHaveCount(0);
    await palette.getByText('Web Chat Bridge (Copy Context Pack)').click();
    await expect(page.getByText(/Include JSON sync-back prompt/i)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText(/Include JSON sync-back prompt/i)).toHaveCount(0);

    // 8. Mobile 390px sanity check (at default 100% font size)
    await page.evaluate(() => localStorage.setItem('contextdeck_font_size', 'standard'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('main', { timeout: 10_000 });
    await assertCleanGeometry(page, 'Mobile 390px Board (Light)');

    expect(pageErrors).toEqual([]);
  } finally {
    await context.close();
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});
