import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConflictError,
  ContextDeckStore,
  CorruptDataError,
  SecurityError,
  ValidationError,
  classifyProcessGroupIdentitySync,
  executeSupervisedCommand,
  isProcessGroupAlive,
  isValidNativeSessionId,
  loadBoardBindingsSync,
  removeBoardBinding,
  resolveAbsoluteExecutable,
  resolveRunnerConfigPaths,
  resolveTrustedProjectRoot,
  sameSessionExternalRef,
  saveBoardBinding,
  terminateProcessGroup,
  trustRunnerConfig,
} from '@contextdeck/core';
import { createApp } from '../src/app.js';
import { startServer } from '../src/server.js';
import { ensureWorkspaceTokenSync, readWorkspaceToken } from '../src/security.js';
import {
  discoverAllLocalSessions,
  linkDiscoveredSessions,
  verifyLocalSessionBelongsToProject,
} from '../src/session-discovery.js';
import { installAutoSyncHooks, runSeamlessBackfill, syncSingleSessionViaCli } from '../src/backfill.js';
import { buildRunnerArgs, dispatchAnnotationToLocalRunner, resolveAutoRunner } from '../src/runner.js';

const tmpDirs: string[] = [];

function isolatedEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: homeDir,
    CONTEXTDECK_HOME: path.join(homeDir, '.contextdeck'),
    CODEX_HOME: path.join(homeDir, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'),
  };
}

async function makeTempDir(prefix = 'contextdeck-audit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function writeFakeCli(dir: string, name: string, scriptBody: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, `#!/usr/bin/env node\nif (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.164.0'); process.exit(0); }\n${scriptBody}\n`, { mode: 0o755 });
  await fs.chmod(filePath, 0o755);
  return filePath;
}

async function setupTrustedRunners(
  homeDir: string,
  config: Record<string, unknown>,
  trust = true,
): Promise<void> {
  for (const entry of Object.values((config.runners ?? {}) as Record<string, Record<string, unknown>>)) {
    entry.modes ??= Object.fromEntries(['question', 'backfill', 'session_sync', 'change_request'].map(mode => [mode, { model: 'fixture-model' }]));
  }
  const env = isolatedEnv(homeDir);
  const { configPath } = resolveRunnerConfigPaths({ env, homeDir });
  await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  if (trust) {
    await trustRunnerConfig({ env, homeDir });
  }
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('Codex Audit P1 & P2 Hardening Verification', () => {
  it('P1 #1: fails closed without trusted runners.yaml and enforces read-only args for questions while gating dangerous permissions', async () => {
    const projectDir = await makeTempDir('cd-proj-');
    const homeDir = await makeTempDir('cd-home-');
    const binDir = await makeTempDir('cd-bin-');
    const logFile = path.join(binDir, 'invocations.jsonl');

    const fakeAgy = await writeFakeCli(
      binDir,
      'agy',
      `
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
      process.stdout.write('Fake agent answer ok\\n');
      `,
    );

    const store = new ContextDeckStore(projectDir);
    await store.createBoard({ title: 'Trust Boundary', slug: 'trust-board' });
    const env = isolatedEnv(homeDir);
    const { app, token, close } = createApp({ store, port: 4310, env, homeDir });
    const authJson = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    try {
      // 1. No runners.yaml -> /api/runners fails closed; POST /annotations does NOT spawn; /dispatch returns 403
      const runnersRes = await app.request('http://127.0.0.1:4310/api/runners', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(runnersRes.status).toBe(200);
      const runnersBody = (await runnersRes.json()) as { trusted: boolean; available: unknown[] };
      expect(runnersBody.trusted).toBe(false);
      expect(runnersBody.available).toEqual([]);

      const qRes = await app.request('http://127.0.0.1:4310/api/boards/trust-board/annotations', {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({ kind: 'question', lens: 'brief', prompt: 'Should not run yet', dispatch: true }),
      });
      expect(qRes.status).toBe(201);
      const qCreated = (await qRes.json()) as { id: string; status: string };
      expect(qCreated.status).toBe('open');
      expect(fsSync.existsSync(logFile)).toBe(false);

      const dispatchUntrusted = await app.request(
        `http://127.0.0.1:4310/api/boards/trust-board/annotations/${qCreated.id}/dispatch`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      );
      expect(dispatchUntrusted.status).toBe(403);

      // 2. Write runners.yaml WITHOUT trusting -> still 403!
      await setupTrustedRunners(
        homeDir,
        {
          enabled: true,
          runners: {
            antigravity: {
              enabled: true,
              binary: fakeAgy,
              allowQuestion: true,
              allowChangeRequest: true,
              allowDangerousPermissions: true,
            },
          },
        },
        false,
      );
      const dispatchStillUntrusted = await app.request(
        `http://127.0.0.1:4310/api/boards/trust-board/annotations/${qCreated.id}/dispatch`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      );
      expect(dispatchStillUntrusted.status).toBe(403);

      // 3. Trust runners.yaml WITHOUT board binding -> dispatch MUST still fail closed (403, P1 #1)!
      await trustRunnerConfig({ env, homeDir });
      const dispatchUnbound = await app.request(
        `http://127.0.0.1:4310/api/boards/trust-board/annotations/${qCreated.id}/dispatch`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      );
      expect(dispatchUnbound.status).toBe(403);

      // 3b. Bind board locally via saveBoardBinding, but Antigravity without allowReadOnlyInPlanMode: true
      // is disabled for read-only questions by default (P1 #2)!
      await saveBoardBinding({
        boardSlug: 'trust-board',
        projectPath: projectDir,
        deckDir: store.deckDir,
        env,
        homeDir,
      });
      expect(() =>
        buildRunnerArgs(
          {
            harness: 'antigravity',
            cli: 'agy',
            binaryPath: fakeAgy,
            label: 'Antigravity (agy)',
            allowQuestion: true,
            allowBackfill: true,
            allowSessionSync: true,
            allowChangeRequest: false,
            allowReadOnlyInPlanMode: false,
            allowDangerousPermissions: false,
          },
          'question',
          'blocked by default',
        ),
      ).toThrow(SecurityError);

      // 3c. A fake Codex adapter runs questions with enforced read-only arguments.
      await setupTrustedRunners(
        homeDir,
        {
          enabled: true,
          runners: {
            codex: {
              enabled: true,
              binary: fakeAgy,
              allowQuestion: true,
              allowChangeRequest: true,
              allowDangerousPermissions: true,
            },
          },
        },
        true,
      );
      const dispatchQ = await app.request(
        `http://127.0.0.1:4310/api/boards/trust-board/annotations/${qCreated.id}/dispatch`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      );
      expect(dispatchQ.status).toBe(200);

      // Wait for fake CLI to complete (allow generous headroom under parallel test load)
      for (let i = 0; i < 120; i += 1) {
        const list = await store.listAnnotations('trust-board');
        if (list.find((a) => a.id === qCreated.id)?.status === 'answered') break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const lines1 = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(lines1).toHaveLength(1);
      expect(lines1[0].argv).toContain('-s');
      expect(lines1[0].argv).toContain('read-only');
      expect(lines1[0].argv).not.toContain('--dangerously-skip-permissions');
      // Prompt delivered via stdin, NOT embedded in argv (P2 #4)
      expect(lines1[0].argv.join(' ')).not.toContain('Should not run yet');

      // 4. Default change_request (allowDangerousPermissions: false) does NOT pass --dangerously-skip-permissions
      await setupTrustedRunners(
        homeDir,
        {
          enabled: true,
          runners: {
            codex: {
              enabled: true,
              binary: fakeAgy,
              allowQuestion: true,
              allowChangeRequest: true,
              allowDangerousPermissions: false,
            },
          },
        },
        true,
      );
      const crRes = await app.request('http://127.0.0.1:4310/api/boards/trust-board/annotations', {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({ kind: 'change_request', lens: 'brief', prompt: 'Safe change', dispatch: true }),
      });
      expect(crRes.status).toBe(201);
      const crCreated = (await crRes.json()) as { id: string };
      for (let i = 0; i < 120; i += 1) {
        const list = await store.listAnnotations('trust-board');
        if (list.find((a) => a.id === crCreated.id)?.status === 'resolved') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const lines2 = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      expect(lines2).toHaveLength(2);
      expect(lines2[1].argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');

      // 5. Verify Claude read-only flags disable tools, MCP, hooks, and plugins, and Codex never emits removed --full-auto
      const claudeArgs = buildRunnerArgs(
        {
          harness: 'claude-code',
          cli: 'claude',
          binaryPath: '/usr/bin/claude',
          label: 'Claude',
          allowQuestion: true,
          allowBackfill: true,
          allowSessionSync: true,
          allowChangeRequest: false,
          allowDangerousPermissions: true,
        },
        'question',
        'hello',
      );
      expect(claudeArgs).toContain('--safe-mode');
      expect(claudeArgs).toContain('--strict-mcp-config');
      expect(claudeArgs).toContain('--tools');
      expect(claudeArgs).not.toContain('--dangerously-skip-permissions');

      const codexDangerousArgs = buildRunnerArgs(
        {
          harness: 'codex',
          cli: 'codex',
          binaryPath: '/usr/bin/codex',
          label: 'Codex',
          allowQuestion: true,
          allowBackfill: true,
          allowSessionSync: true,
          allowChangeRequest: true,
          allowDangerousPermissions: true,
        },
        'change_request',
        'update file',
      );
      expect(codexDangerousArgs).not.toContain('--full-auto');
      expect(codexDangerousArgs).toContain('--dangerously-bypass-approvals-and-sandbox');
    } finally {
      await close();
    }
  });

  it('P1 #2: blocks unbound or mismatched board projectPath for mirrors and hook installation until bound locally', async () => {
    const wsDir = await makeTempDir('cd-ws-');
    const otherProj = await makeTempDir('cd-other-');
    const homeDir = await makeTempDir('cd-home-');

    // Other checkout HAS a real .contextdeck and AGENTS.md
    await fs.mkdir(path.join(otherProj, '.contextdeck'), { recursive: true });
    await fs.writeFile(path.join(otherProj, 'AGENTS.md'), '# Other Project\n', 'utf8');

    const store = new ContextDeckStore(wsDir);
    await store.createBoard({
      title: 'Shared Board',
      slug: 'shared-board',
      projectPath: otherProj,
    });
    const env = isolatedEnv(homeDir);
    const { app, token, close } = createApp({ store, port: 4310, env, homeDir });

    try {
      // Unbound external projectPath: mirror must NOT touch otherProj, hooks/install must return 403
      await store.writeLiveContextMirror('shared-board', { env, homeDir });
      expect(fsSync.existsSync(path.join(otherProj, '.contextdeck', 'LIVE_CONTEXT.md'))).toBe(false);
      expect(fsSync.existsSync(path.join(otherProj, '.contextdeck', 'LIVE_CONTEXT.shared-board.md'))).toBe(false);

      const hookFail = await app.request('http://127.0.0.1:4310/api/boards/shared-board/hooks/install', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(hookFail.status).toBe(403);
      expect(await fs.readFile(path.join(otherProj, 'AGENTS.md'), 'utf8')).toBe('# Other Project\n');

      // Bind locally via saveBoardBinding -> legacy replacement reports conflict,
      // and points to the EXACT external mirror file that actually exists on disk (P2 #14)
      await fs.writeFile(
        path.join(otherProj, 'AGENTS.md'),
        '# Other Project\n\n<!-- contextdeck:live-context -->\nOLD WORKSPACE MIRROR\n<!-- contextdeck:live-context -->\n',
        'utf8',
      );
      await saveBoardBinding({
        boardSlug: 'shared-board',
        projectPath: otherProj,
        deckDir: store.deckDir,
        env,
        homeDir,
      });

      const hookOk = await app.request('http://127.0.0.1:4310/api/boards/shared-board/hooks/install', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(hookOk.status).toBe(409);
      expect(await fs.readFile(path.join(otherProj, 'AGENTS.md'), 'utf8')).toContain('OLD WORKSPACE MIRROR');
      // Explicit fixture edit resolves the legacy block; installation only appends new instructions.
      await fs.writeFile(path.join(otherProj, 'AGENTS.md'), '# Other Project\n');
      const installed = await app.request('http://127.0.0.1:4310/api/boards/shared-board/hooks/install', {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
      });
      expect(installed.status).toBe(200);
      const expectedMirrorName = await store.getExternalMirrorFilename('shared-board');
      const agentsContent = await fs.readFile(path.join(otherProj, 'AGENTS.md'), 'utf8');
      expect(agentsContent).toContain(`.contextdeck/${expectedMirrorName}`);
      expect(agentsContent).not.toContain('OLD WORKSPACE MIRROR');
      const actualMirror = await fs.readFile(
        path.join(otherProj, '.contextdeck', expectedMirrorName),
        'utf8',
      );
      expect(actualMirror).toContain('Shared Board');
    } finally {
      await close();
    }
  });

  it('P1 #3: rejects in-deck symlinks aliasing board files (LIVE_CONTEXT.md, brief.depth.json, annotations)', async () => {
    const dir = await makeTempDir('cd-sym-');
    const store = new ContextDeckStore(dir);
    await store.createBoard({ title: 'Symlink Test', slug: 'sym-board', brief: 'ORIGINAL BRIEF CONTENT' });
    const boardDir = store.boardPath('sym-board');
    const briefPath = path.join(boardDir, 'brief.md');

    // 1. LIVE_CONTEXT.md -> brief.md
    const mirrorLink = path.join(boardDir, 'LIVE_CONTEXT.md');
    await fs.rm(mirrorLink, { force: true });
    await fs.symlink(briefPath, mirrorLink);
    await expect(store.writeLiveContextMirror('sym-board')).rejects.toThrow(SecurityError);
    expect(await fs.readFile(briefPath, 'utf8')).toBe('ORIGINAL BRIEF CONTENT');
    await fs.unlink(mirrorLink);

    // 2. brief.depth.json -> brief.md
    const depthLink = path.join(boardDir, 'brief.depth.json');
    await fs.symlink(briefPath, depthLink);
    await expect(
      store.updateBriefDepth('sym-board', [{ id: 's1', title: 'Hijack', glance: [], detail: 'evil', linkedDecisionIds: [] }]),
    ).rejects.toThrow(SecurityError);
    expect(await fs.readFile(briefPath, 'utf8')).toBe('ORIGINAL BRIEF CONTENT');
    await fs.unlink(depthLink);

    // 3. annotations/ann_evil.json -> ../brief.md
    const annDir = path.join(boardDir, 'annotations');
    await fs.mkdir(annDir, { recursive: true });
    await fs.symlink(briefPath, path.join(annDir, 'ann_evil.json'));
    await expect(store.deleteAnnotation('sym-board', 'ann_evil')).rejects.toThrow(SecurityError);
    expect(await fs.readFile(briefPath, 'utf8')).toBe('ORIGINAL BRIEF CONTENT');
    await fs.unlink(path.join(annDir, 'ann_evil.json'));

    // 4. deleteMedia with symlinked media asset aliasing another file must throw SecurityError
    const mediaDir = path.join(boardDir, 'media');
    await fs.mkdir(mediaDir, { recursive: true });
    const victimDoc = await store.addMedia('sym-board', {
      title: 'Victim Doc',
      kind: 'doc',
      content: 'DO NOT DELETE ME',
    });
    const decoyDoc = await store.addMedia('sym-board', {
      title: 'Decoy Doc',
      kind: 'doc',
      content: 'decoy',
    });
    const victimFile = path.join(mediaDir, victimDoc.filePath!);
    const decoyFile = path.join(mediaDir, decoyDoc.filePath!);
    await fs.unlink(decoyFile);
    await fs.symlink(victimFile, decoyFile);
    await expect(store.deleteMedia('sym-board', decoyDoc.id)).rejects.toThrow(SecurityError);
    expect(await fs.readFile(victimFile, 'utf8')).toBe('DO NOT DELETE ME');
  });

  it('P1 #4, P2 #11, P2 #19: filters discovery by verified projectRoot, reads bounded prefixes, deduplicates hook+discovery refs, and prevents cross-board rebind', async () => {
    const projA = await makeTempDir('cd-proja-');
    const projB = await makeTempDir('cd-projb-');
    const homeDir = await makeTempDir('cd-home-');

    const realProjA = await fs.realpath(projA);
    const realProjB = await fs.realpath(projB);

    // Create fixture Claude sessions for Project A (with a 2MB tail) and Project B (secret)
    const claudeDirA = path.join(homeDir, '.claude', 'projects', 'proj-a');
    const claudeDirB = path.join(homeDir, '.claude', 'projects', 'proj-b');
    await fs.mkdir(claudeDirA, { recursive: true });
    await fs.mkdir(claudeDirB, { recursive: true });

    const sessIdA = randomUUID();
    const sessIdB = randomUUID();
    const lineA = JSON.stringify({
      type: 'user',
      cwd: realProjA,
      timestamp: '2026-11-29T10:00:00.000Z',
      message: { content: 'Build the realtime sync engine for Project A' },
    });
    // Add 512KB trailing noise after line 1 to verify bounded prefix read works
    await fs.writeFile(path.join(claudeDirA, `${sessIdA}.jsonl`), `${lineA}\n${'x'.repeat(512 * 1024)}\n`);

    const lineB = JSON.stringify({
      type: 'user',
      cwd: realProjB,
      timestamp: '2026-11-29T10:01:00.000Z',
      message: { content: 'TOP SECRET Project B launch keys and roadmap' },
    });
    // Also add a later turn moving cwd to projA to verify multi-cwd thread cannot leak projB's first prompt to projA (P1 #4)
    const lineBMoved = JSON.stringify({
      type: 'user',
      cwd: realProjA,
      timestamp: '2026-11-29T10:02:00.000Z',
      message: { content: 'Now inspecting project A briefly' },
    });
    await fs.writeFile(path.join(claudeDirB, `${sessIdB}.jsonl`), `${lineB}\n${lineBMoved}\n`);

    const env = isolatedEnv(homeDir);
    const store = new ContextDeckStore(projA);
    await store.createBoard({ title: 'Board A', slug: 'board-a' });
    await store.createBoard({ title: 'Board B', slug: 'board-b' });

    // 1. Discovery scoped to projA MUST NOT return Project B excerpts (even after cwd moved to projA later)
    const discoveredA = await discoverAllLocalSessions({
      projectRoot: realProjA,
      homeDir,
    });
    expect(discoveredA).toHaveLength(1);
    expect(discoveredA[0].externalRef).toBe(sessIdA);
    expect(discoveredA[0].summary).not.toContain('TOP SECRET');

    // 2. Hook-registered prefixed externalRef matches bare discovered session (P2 #11)
    await store.registerSession('board-a', {
      title: 'Hook Session A',
      harness: 'claude-code',
      externalRef: `claude-code:${sessIdA}`,
    });
    const sessionsA = await store.listSessions('board-a');
    const discoveredAfterHook = await discoverAllLocalSessions({
      projectRoot: realProjA,
      existingSessions: sessionsA,
      homeDir,
    });
    expect(discoveredAfterHook[0].linkedSessionId).toBe(sessionsA[0].id);

    // 3. Attempting to link or register the same session into board-b throws ConflictError (no silent rebind!)
    await expect(
      linkDiscoveredSessions({
        store,
        boardSlug: 'board-b',
        externalRefs: [`claude-code:${sessIdA}`],
        env,
        homeDir,
      }),
    ).rejects.toThrow(ConflictError);

    // Verify option-shaped native IDs are rejected & equal bare IDs across different harnesses do NOT conflate (P2 #11)
    expect(isValidNativeSessionId('claude-code', '--dangerously-skip-permissions')).toBe(false);
    expect(isValidNativeSessionId('codex', '-c')).toBe(false);
    expect(isValidNativeSessionId('claude-code', sessIdA)).toBe(true);
    expect(sameSessionExternalRef(sessIdA, 'claude-code', sessIdA, 'codex')).toBe(false);
    expect(sameSessionExternalRef(`claude-code:${sessIdA}`, 'claude-code', sessIdA, 'claude-code')).toBe(true);
  });

  it('P1 #5 & P2 #17: backfill uses refresh jobs, refuses stale version overwrites or deleted diagram resurrection, and handles corrupt jobs.json & restart reconciliation', async () => {
    const dir = await makeTempDir('cd-bf-');
    const homeDir = await makeTempDir('cd-home-');
    const binDir = await makeTempDir('cd-bin-');

    const store = new ContextDeckStore(dir);
    await store.createBoard({ title: 'Backfill Concurrency', slug: 'bf-board' });
    const d1 = await store.recordDecision('bf-board', { title: 'Use v1', status: 'accepted' });
    const diag = await store.upsertDiagram('bf-board', {
      title: 'Arch Diagram',
      kind: 'mermaid',
      content: 'graph TD; A-->B;',
      basedOnDecisions: [d1.id],
    });
    await store.recordDecision('bf-board', {
      title: 'Use v2',
      status: 'accepted',
      supersedes: d1.id, expectedSupersedesVersion: d1.version ?? 1,
    });

    // Direct store-level version & existence gates:
    // Updating diagram with wrong expectedVersion throws ConflictError
    await expect(
      store.upsertDiagram('bf-board', {
        id: diag.id,
        title: diag.title,
        kind: 'mermaid',
        content: 'graph TD; A-->STALE;',
        expectedVersion: 99,
        requireExisting: true,
      }),
    ).rejects.toThrow(ConflictError);

    // Deleting diagram then trying backfill upsert with requireExisting: true throws NotFoundError (no resurrection!)
    await store.deleteDiagram('bf-board', diag.id);
    await expect(
      store.upsertDiagram('bf-board', {
        id: diag.id,
        title: diag.title,
        kind: 'mermaid',
        content: 'graph TD; ZOMBIE-->BACK;',
        requireExisting: true,
      }),
    ).rejects.toThrow(/no longer exists/i);

    // End-to-end backfill concurrency: recreate diagram, start backfill with slow fake CLI,
    // publish human v2 mid-run, and verify backfill refuses to overwrite v2!
    const diag2 = await store.upsertDiagram('bf-board', {
      title: 'Race Diagram',
      kind: 'mermaid',
      content: 'graph TD; Old-->State;',
      basedOnDecisions: [d1.id],
    });
    const fakeAgy = await writeFakeCli(
      binDir,
      'agy',
      'setTimeout(() => { process.stdout.write("graph TD; StaleBackfill-->ShouldNotWin;\\n"); process.exit(0); }, 350);',
    );
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          codex: {
            enabled: true,
            binary: fakeAgy,
            allowBackfill: true,
          },
        },
      },
      true,
    );

    const bfEnv = isolatedEnv(homeDir);
    await saveBoardBinding({
      boardSlug: 'bf-board',
      projectPath: dir,
      deckDir: store.deckDir,
      env: bfEnv,
      homeDir,
    });
    const bfRes = await runSeamlessBackfill({
      store,
      boardSlug: 'bf-board',
      triggerReason: 'Test race',
      broadcast: () => {},
      env: bfEnv,
      homeDir,
    });
    const diagBfJob = bfRes.jobs.find((j) => j.targetId === diag2.id);
    expect(diagBfJob?.status).toBe('running');
    expect(diagBfJob?.refreshJobId).toBeTruthy();

    // While backfill is running, Catch up sees the active refresh job (no duplicate queueing)
    const activeJobs = await store.listJobs('bf-board');
    expect(activeJobs.some((j) => j.artifactId === diag2.id && j.status === 'claimed')).toBe(true);

    // Human publishes v2 while backfill is still generating
    await store.upsertDiagram('bf-board', {
      id: diag2.id,
      title: diag2.title,
      kind: 'mermaid',
      content: 'graph TD; Human-->V2Wins;',
      basedOnDecisions: [d1.id],
    });

    // Wait for background backfill attempt to finish + extra window to ensure NO follow-up backfill
    // overwrites the human's v2 edit with generated v3 (Round 8 P1 regression guard!)
    for (let i = 0; i < 40; i += 1) {
      const bfList = await store.listBackfillJobs('bf-board');
      const cur = bfList.find((j) => j.id === diagBfJob?.id);
      if (cur && cur.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 450));

    const finalDiag = (await store.listDiagrams('bf-board')).find((d) => d.id === diag2.id)!;
    expect(finalDiag.version).toBe(2);
    expect(finalDiag.content).toBe('graph TD; Human-->V2Wins;');

    // P2 #17: Reconcile abandoned running backfill job on startup
    await store.upsertBackfillJob('bf-board', {
      id: 'bf_stuck01',
      status: 'running',
      targetType: 'diagram',
      targetId: diag.id,
      targetTitle: diag.title,
      triggerReason: 'Prior crash',
      startedAt: new Date().toISOString(),
    });
    const reconciled = await store.reconcileStaleBackfillJobs();
    expect(reconciled).toBe(1);
    const jobsAfter = await store.listBackfillJobs('bf-board');
    expect(jobsAfter.find((j) => j.id === 'bf_stuck01')?.status).toBe('error');
    expect(jobsAfter.find((j) => j.id === 'bf_stuck01')?.error).toContain('Interrupted');

    // P2 #17: Malformed jobs.json throws CorruptDataError instead of wiping history
    const jobsPath = path.join(store.boardPath('bf-board'), 'backfill', 'jobs.json');
    await fs.writeFile(jobsPath, '{not valid json', 'utf8');
    await expect(store.listBackfillJobs('bf-board')).rejects.toThrow(CorruptDataError);
    await expect(
      store.upsertBackfillJob('bf-board', {
        id: 'bf_next01',
        status: 'completed',
        targetType: 'live_context',
        targetId: 'live_context',
        targetTitle: 'Mirror',
        triggerReason: 'Test',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      }),
    ).rejects.toThrow(CorruptDataError);
  });

  it('P1 #7 & P2 #12: supervised command kills process trees on timeout, bounds output, treats signal exits as failures, and rejects relative PATH', async () => {
    const dir = await makeTempDir('cd-proc-');
    const childPidFile = path.join(dir, 'grandchild.pid');

    // Spawn a script that spawns a grandchild ignoring SIGTERM and floods stdout
    const res = await executeSupervisedCommand({
      argv: [
        process.execPath,
        '-e',
        `
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
        process.stdout.write('A'.repeat(200000));
        setInterval(() => {}, 1000);
        `,
      ],
      cwd: dir,
      timeoutMs: 300,
      maxCaptureBytes: 4096,
    });

    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThanOrEqual(4096);

    // Grandchild must be dead after escalation completes (allow brief kernel/launchd reap window on macOS)
    const rawPid = (await fs.readFile(childPidFile, 'utf8')).trim();
    const gcPid = Number(rawPid);
    expect(Number.isInteger(gcPid) && gcPid > 1, `Invalid gcPid: ${JSON.stringify(rawPid)}`).toBe(true);
    let gcAlive = true;
    const reapDeadline = Date.now() + 500;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(gcPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        gcAlive = false;
        break;
      }
    }
    expect(gcAlive, `gcPid=${gcPid} still alive after SIGKILL escalation`).toBe(false);

    // Signal-only exit (self-SIGKILL) must have ok: false
    const sigRes = await executeSupervisedCommand({
      argv: [process.execPath, '-e', 'process.kill(process.pid, "SIGKILL")'],
      cwd: dir,
      timeoutMs: 5000,
    });
    expect(sigRes.ok).toBe(false);
    expect(sigRes.signal).toBe('SIGKILL');

    // P2 #12: Relative PATH directories are ignored by resolveAbsoluteExecutable
    const relBin = await writeFakeCli(dir, 'myfakecli', 'console.log("hi")');
    expect(resolveAbsoluteExecutable('myfakecli', { env: { PATH: '.' } })).toBeNull();
    expect(resolveAbsoluteExecutable('myfakecli', { env: { PATH: dir } })).toBe(await fs.realpath(relBin));
  });

  it('P1 #8: session CLI sync acknowledges only the delivered snapshot revision and leaves cursor unchanged on mirror-only refresh', async () => {
    const dir = await makeTempDir('cd-sync-');
    const homeDir = await makeTempDir('cd-home-');
    const binDir = await makeTempDir('cd-bin-');

    const syncUuidA = randomUUID();
    const syncUuidB = randomUUID();
    const store = new ContextDeckStore(dir);
    await store.createBoard({ title: 'Sync Honesty', slug: 'sync-board' });
    const sess = await store.registerSession('sync-board', {
      title: 'Codex Worker',
      harness: 'codex',
      externalRef: `codex:${syncUuidA}`,
      lastSyncedRevision: 1,
    });
    await store.recordDecision('sync-board', { title: 'Decision R2', status: 'accepted' });
    const snapBefore = await store.getSnapshot('sync-board');
    const revBefore = snapBefore.config.revision;

    const syncEnv = isolatedEnv(homeDir);
    // 1. Without trusted CLI -> mirror-only refresh MUST NOT advance cursor!
    const mirrorOnly = await syncSingleSessionViaCli({
      store,
      boardSlug: 'sync-board',
      sessionId: sess.id,
      broadcast: () => {},
      env: syncEnv,
      homeDir,
    });
    expect(mirrorOnly.summary).toContain('cursor unchanged');
    const afterMirror = (await store.listSessions('sync-board')).find((s) => s.id === sess.id)!;
    expect(afterMirror.lastSyncedRevision).toBe(1);

    // 2. With trusted Codex CLI + workspace binding:
    await saveBoardBinding({
      boardSlug: 'sync-board',
      projectPath: dir,
      deckDir: store.deckDir,
      env: syncEnv,
      homeDir,
    });
    const fakeCodex = await writeFakeCli(
      binDir,
      'codex',
      'setTimeout(() => { process.stdout.write("Absorbed.\\n"); process.exit(0); }, 400);',
    );
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          codex: {
            enabled: true,
            binary: fakeCodex,
            allowSessionSync: true,
          },
        },
      },
      true,
    );

    // 2a. Round 2 P1 #7: Unverified native thread (no local session belonging to bound project) MUST fail closed!
    const unverified = await syncSingleSessionViaCli({
      store,
      boardSlug: 'sync-board',
      sessionId: sess.id,
      broadcast: () => {},
      env: syncEnv,
      homeDir,
    });
    expect(unverified.summary).toContain('could not be verified');
    expect((await store.listSessions('sync-board')).find((s) => s.id === sess.id)?.lastSyncedRevision).toBe(1);

    // 2b. Create verified Codex session transcript belonging to `dir`, then run sync while Decision R3 lands mid-run
    const codexSessDir = path.join(homeDir, '.codex', 'sessions', '2026', '11', '29');
    await fs.mkdir(codexSessDir, { recursive: true });
    await fs.writeFile(
      path.join(codexSessDir, `rollout-2026-11-29-${syncUuidA}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: syncUuidA, cwd: dir } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Work on sync board' } })}\n`,
    );

    const syncPromise = syncSingleSessionViaCli({
      store,
      boardSlug: 'sync-board',
      sessionId: sess.id,
      broadcast: () => {},
      env: syncEnv,
      homeDir,
    });
    await new Promise((r) => setTimeout(r, 120));
    await store.recordDecision('sync-board', { title: 'Decision R3 Mid-Run', status: 'accepted' });
    const done = await syncPromise;
    expect(done.status).toBe('completed');

    const finalSnap = await store.getSnapshot('sync-board');
    expect(finalSnap.config.revision).toBeGreaterThan(revBefore);
    const afterCli = finalSnap.sessions.find((s) => s.id === sess.id)!;
    expect(afterCli.lastSyncedRevision).toBe(revBefore);

    // 2c. Round 2 P2 #6: Deleting the session mid-run writes a terminal error BackfillJob instead of staying running
    const sess2 = await store.registerSession('sync-board', {
      title: 'Transient Session',
      harness: 'codex',
      externalRef: `codex:${syncUuidB}`,
      lastSyncedRevision: 1,
    });
    await fs.writeFile(
      path.join(codexSessDir, `rollout-2026-11-29-${syncUuidB}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: syncUuidB, cwd: dir } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Transient work' } })}\n`,
    );
    const midDeleteSync = syncSingleSessionViaCli({
      store,
      boardSlug: 'sync-board',
      sessionId: sess2.id,
      broadcast: () => {},
      env: syncEnv,
      homeDir,
    });
    await new Promise((r) => setTimeout(r, 100));
    await store.deleteSession('sync-board', sess2.id);
    const deletedRes = await midDeleteSync;
    expect(deletedRes.status).toBe('error');
    const persistedJobs = await store.listBackfillJobs('sync-board');
    expect(persistedJobs.find((j) => j.id === deletedRes.id)?.status).toBe('error');
  });

  it('P1 #10: rejects symlinked .runtime / token files and invalid token encodings', async () => {
    const dir = await makeTempDir('cd-tok-');
    const homeDir = await makeTempDir('cd-tok-home-');
    const env = isolatedEnv(homeDir);
    const tokOpts = { env, homeDir };
    const deckDir = path.join(dir, '.contextdeck');
    const decoyDir = await makeTempDir('cd-decoy-');
    const decoyFile = path.join(decoyDir, 'secret.txt');
    await fs.writeFile(decoyFile, 'not a hex token but longer than 32 characters easily\n', { mode: 0o644 });
    await fs.mkdir(deckDir, { recursive: true });

    // 1. Symlinked .runtime directory rejected
    const runtimeDir = path.join(deckDir, '.runtime');
    await fs.symlink(decoyDir, runtimeDir);
    expect(() => ensureWorkspaceTokenSync(runtimeDir, tokOpts)).toThrow(SecurityError);
    await fs.unlink(runtimeDir);

    // 2. Symlinked .runtime/token rejected without chmodding target
    await fs.mkdir(runtimeDir, { mode: 0o700 });
    await fs.symlink(decoyFile, path.join(runtimeDir, 'token'));
    expect(() => ensureWorkspaceTokenSync(runtimeDir, tokOpts)).toThrow(SecurityError);
    const decoyStat = await fs.stat(decoyFile);
    expect(decoyStat.mode & 0o777).toBe(0o644);
    await fs.unlink(path.join(runtimeDir, 'token'));

    // 3. Long non-hex plain text file at .runtime/token rejected
    await fs.writeFile(path.join(runtimeDir, 'token'), 'this is a long plain text file not a 64 hex token\n');
    expect(() => ensureWorkspaceTokenSync(runtimeDir, tokOpts)).toThrow(SecurityError);
    await fs.unlink(path.join(runtimeDir, 'token'));

    // 4. Hard-linked 64-hex token file rejected without chmodding target (P1 #10)
    const hardTarget = path.join(dir, 'hard-token.txt');
    await fs.writeFile(hardTarget, `${'a'.repeat(64)}\n`, { mode: 0o644 });
    await fs.link(hardTarget, path.join(runtimeDir, 'token'));
    expect(() => ensureWorkspaceTokenSync(runtimeDir, tokOpts)).toThrow(SecurityError);
    expect((await fs.stat(hardTarget)).mode & 0o777).toBe(0o644);
    await fs.unlink(path.join(runtimeDir, 'token'));

    // 5. Clean initialization produces valid 64-hex token and concurrent reuse returns identical token
    const tok = ensureWorkspaceTokenSync(runtimeDir, tokOpts);
    expect(tok).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureWorkspaceTokenSync(runtimeDir, tokOpts)).toBe(tok);
  });

  it('P2 #13, P2 #14, P2 #15, P2 #16, P2 #18: atomic dispatch claim, workspace mirror ownership, client-agnostic mirror, annotation events, and hook metadata preservation', async () => {
    const dir = await makeTempDir('cd-p2-');
    const store = new ContextDeckStore(dir);
    await store.createBoard({ title: 'Board Default', slug: 'board-default', setAsDefault: true });
    await store.createBoard({ title: 'Board Secondary', slug: 'board-secondary' });

    // P2 #14: Updating secondary board does NOT overwrite workspace-level LIVE_CONTEXT.md owned by board-default
    await store.recordDecision('board-default', { title: 'Default Decision', status: 'accepted' });
    await store.recordDecision('board-secondary', { title: 'Secondary Secret Decision', status: 'accepted' });
    const wsMirror = await fs.readFile(path.join(store.deckDir, 'LIVE_CONTEXT.md'), 'utf8');
    expect(wsMirror).toContain('Default Decision');
    expect(wsMirror).not.toContain('Secondary Secret Decision');
    const secMirror = await fs.readFile(path.join(store.boardPath('board-secondary'), 'LIVE_CONTEXT.md'), 'utf8');
    expect(secMirror).toContain('Secondary Secret Decision');

    // P2 #15: applyContextUpdate also updates LIVE_CONTEXT.md automatically
    await store.applyContextUpdate('board-default', {
      decisions: [{ title: 'Pasted Chat Decision', status: 'accepted', summary: 'From web chat' }],
    });
    const wsMirror2 = await fs.readFile(path.join(store.deckDir, 'LIVE_CONTEXT.md'), 'utf8');
    expect(wsMirror2).toContain('Pasted Chat Decision');

    // P2 #13: Atomic dispatch claim prevents duplicate execution & rejects stale claimant
    const cr = await store.createAnnotation('board-default', {
      kind: 'change_request',
      lens: 'brief',
      prompt: 'Do one thing once',
    });
    const claim1 = await store.claimAnnotationDispatch('board-default', cr.id, { runnerHarness: 'codex' });
    expect(claim1.claimed).toBe(true);
    const claim2 = await store.claimAnnotationDispatch('board-default', cr.id, { runnerHarness: 'codex' });
    expect(claim2.claimed).toBe(false);
    expect(claim2.dispatchId).toBe(claim1.dispatchId);

    await expect(
      store.completeAnnotationDispatch('board-default', cr.id, {
        dispatchId: 'dsp_wrong',
        status: 'resolved',
        response: 'stale',
      }),
    ).rejects.toThrow(ConflictError);

    // P1 #13: Ordinary PATCH cannot clear active dispatchId while running
    await expect(
      store.updateAnnotation('board-default', cr.id, { status: 'open' }),
    ).rejects.toThrow(ConflictError);

    // Claimed input is frozen; after completion, edits still emit revision events.
    await expect(store.updateAnnotation('board-default', cr.id, { runnerHarness: 'claude-code' }))
      .rejects.toThrow(ConflictError);
    await store.completeAnnotationDispatch('board-default', cr.id, {
      dispatchId: claim1.dispatchId, status: 'error', error: 'fixture completed',
    });
    const revBeforeHarnessPatch = (await store.readBoardConfig('board-default')).revision;
    await store.updateAnnotation('board-default', cr.id, { runnerHarness: 'claude-code' });
    expect((await store.readBoardConfig('board-default')).revision).toBeGreaterThan(revBeforeHarnessPatch);

    // P2 #16 & P1 #9: Board note event does NOT leak note body; edit & delete bump revision with events
    const note = await store.createAnnotation('board-default', {
      kind: 'note',
      lens: 'brief',
      prompt: 'CONFIDENTIAL_NOTE_PAYLOAD_12345',
    });
    const revAfterCreate = (await store.readBoardConfig('board-default')).revision;
    const eventsAfterCreate = await store.readEvents('board-default');
    expect(eventsAfterCreate.at(-1)?.summary).not.toContain('CONFIDENTIAL_NOTE_PAYLOAD_12345');

    await store.updateAnnotation('board-default', note.id, { prompt: 'Updated note text' });
    const revAfterUpdate = (await store.readBoardConfig('board-default')).revision;
    expect(revAfterUpdate).toBeGreaterThan(revAfterCreate);

    await store.deleteAnnotation('board-default', note.id);
    const revAfterDelete = (await store.readBoardConfig('board-default')).revision;
    expect(revAfterDelete).toBeGreaterThan(revAfterUpdate);
    const eventsAfterDelete = await store.readEvents('board-default');
    expect(eventsAfterDelete.at(-1)?.kind).toBe('annotation.deleted');

    // P2 #18: Hook lifecycle writes preserve source, model, and branchReason
    const agyMetaUuid = randomUUID();
    const disc = await store.registerSession('board-default', {
      title: 'Discovered Session',
      harness: 'antigravity',
      externalRef: `antigravity:${agyMetaUuid}`,
      source: 'discovered',
      model: 'gemini-4-neon-xhigh',
      branchReason: '/btw branch',
    });
    const idled = await store.markHookSessionIdle({
      externalRef: `antigravity:${agyMetaUuid}`,
      harness: 'antigravity',
    });
    expect(idled).toBe(true);
    const afterIdle = (await store.listSessions('board-default')).find((s) => s.id === disc.id)!;
    expect(afterIdle.status).toBe('idle');
    expect(afterIdle.source).toBe('discovered');
    expect(afterIdle.model).toBe('gemini-4-neon-xhigh');
    expect(afterIdle.branchReason).toBe('/btw branch');

    const reactivated = await store.upsertHookSession({
      externalRef: `antigravity:${agyMetaUuid}`,
      harness: 'antigravity',
      defaultTitle: 'Should keep existing title',
    });
    expect(reactivated.session.source).toBe('discovered');
    expect(reactivated.session.model).toBe('gemini-4-neon-xhigh');
    expect(reactivated.session.branchReason).toBe('/btw branch');
  });

  it('Round 2 P1 #1, #2, #3, #4, #6, #7, #8, #9 & P2 #1, #2, #3, #4, #5 regression coverage', async () => {
    const dir = await makeTempDir('cd-r2-');
    const homeDir = await makeTempDir('cd-r2-home-');
    const projectA = await makeTempDir('cd-r2-proj-a-');
    const projectB = await makeTempDir('cd-r2-proj-b-');
    const env = isolatedEnv(homeDir);

    // 1. Round 2 P1 #1: Codex & Claude read-only runner flags disable MCP servers, user config, rules, hooks, and tools
    const codexQ = buildRunnerArgs(
      {
        harness: 'codex',
        cli: 'codex',
        binaryPath: '/opt/homebrew/bin/codex',
        label: 'Codex',
        allowQuestion: true,
        allowBackfill: true,
        allowSessionSync: true,
        allowChangeRequest: false,
        allowDangerousPermissions: false,
      },
      'question',
      'What changed?',
    );
    expect(codexQ).toContain('--ignore-user-config');
    expect(codexQ).toContain('--ignore-rules');
    expect(codexQ).toContain('mcp_servers={}');
    expect(codexQ).toContain('hooks');

    const claudeQ = buildRunnerArgs(
      {
        harness: 'claude-code',
        cli: 'claude',
        binaryPath: '/usr/local/bin/claude',
        label: 'Claude',
        allowQuestion: true,
        allowBackfill: true,
        allowSessionSync: true,
        allowChangeRequest: false,
        allowDangerousPermissions: false,
      },
      'question',
      'What changed?',
    );
    expect(claudeQ).toContain('--safe-mode');
    expect(claudeQ).toContain('--restricted');
    expect(claudeQ).toContain('--strict-mcp-config');
    expect(claudeQ).toContain('--setting-sources');
    expect(claudeQ).toContain('--disable-slash-commands');
    expect(claudeQ).toContain('--tools');

    // Non-UUID thread names rejected for Codex/Claude/Antigravity (Round 2 P1 #7)
    expect(isValidNativeSessionId('codex', 'my-named-thread')).toBe(false);
    expect(isValidNativeSessionId('claude-code', 'named-session')).toBe(false);
    expect(isValidNativeSessionId('codex', randomUUID())).toBe(true);

    // 2. Round 2 P1 #2: deleteMedia ignores foreign history filePaths and addMedia rejects symlink target
    const store = new ContextDeckStore(dir);
    await store.createBoard({ title: 'R2 Board', slug: 'r2-board' });
    const otherArt = await store.addMedia('r2-board', {
      id: 'art_other',
      title: 'Protected Artifact',
      kind: 'doc',
      fileBuffer: Buffer.from('protected payload'),
      fileName: 'protected.txt',
    });
    const doomedArt = await store.addMedia('r2-board', {
      id: 'art_doomed',
      title: 'Doomed Artifact',
      kind: 'doc',
      fileBuffer: Buffer.from('doomed payload'),
      fileName: 'doomed.txt',
    });
    const mediaDir = path.join(store.boardPath('r2-board'), 'media');
    // Inject foreign filePath into art_doomed's meta history
    const doomedMetaPath = path.join(mediaDir, `${doomedArt.id}.meta.yaml`);
    const doomedMetaRaw = await fs.readFile(doomedMetaPath, 'utf8');
    await fs.writeFile(
      doomedMetaPath,
      doomedMetaRaw.replace(`filePath: ${doomedArt.filePath}`, `filePath: ${otherArt.filePath}`),
      'utf8',
    );
    await store.deleteMedia('r2-board', doomedArt.id);
    // Protected artifact's file MUST still exist!
    expect(fsSync.existsSync(path.join(mediaDir, otherArt.filePath!))).toBe(true);

    // Pre-existing symlink at addMedia destination rejected by assertExactContainedPath
    const externalDecoy = path.join(dir, 'decoy.txt');
    await fs.writeFile(externalDecoy, 'untouched', 'utf8');
    await fs.symlink(externalDecoy, path.join(mediaDir, 'art_sym.v1.txt'));
    await expect(
      store.addMedia('r2-board', {
        id: 'art_sym',
        title: 'Symlink Dest',
        kind: 'doc',
        fileBuffer: Buffer.from('overwrite attempt'),
        fileName: 'x.txt',
      }),
    ).rejects.toThrow(SecurityError);
    expect(await fs.readFile(externalDecoy, 'utf8')).toBe('untouched');

    // 3. Round 2 P1 #3: Deleting a diagram cancels its claimed refresh job AND expectedCreatedAt blocks replacement overwrite
    const origDiag = await store.upsertDiagram('r2-board', {
      id: 'diag_replace',
      title: 'Original Architecture',
      kind: 'mermaid',
      content: 'graph TD\n  A --> B\n',
    });
    const queued = await store.createRefreshJob('r2-board', {
      artifactType: 'diagram',
      artifactId: origDiag.id,
      reason: 'stale',
    });
    const claimed = await store.claimJob('r2-board', {
      jobId: queued.job.id,
      claimedBy: 'backfill-worker',
    });
    await store.deleteDiagram('r2-board', origDiag.id);
    const jobsAfterDelete = await store.listJobs('r2-board');
    expect(jobsAfterDelete.find((j) => j.id === queued.job.id)?.status).toBe('failed');

    await new Promise((r) => setTimeout(r, 15));
    // Recreate replacement diagram with the exact same ID, v1, and identical body
    const replacedDiag = await store.upsertDiagram('r2-board', {
      id: 'diag_replace',
      title: 'Replacement Architecture',
      kind: 'mermaid',
      content: 'graph TD\n  A --> B\n',
    });
    expect(replacedDiag.createdAt).not.toBe(origDiag.createdAt);
    await expect(
      store.upsertDiagram('r2-board', {
        id: 'diag_replace',
        title: 'Original Architecture',
        kind: 'mermaid',
        content: 'graph TD\n  A --> C\n',
        expectedVersion: origDiag.version,
        expectedCreatedAt: origDiag.createdAt,
        jobId: claimed!.id,
        leaseToken: claimed!.leaseToken,
        requireExisting: true,
      }),
    ).rejects.toThrow(ConflictError);

    // 4. Round 2 P1 #4 & Round 3 P0: Crash recovery uses local-only OS-verified runtime records (never shared runnerPid, never pgid <= 1)
    expect(isProcessGroupAlive(1)).toBe(false);
    expect(await terminateProcessGroup(1)).toBe(false);

    const cr = await store.createAnnotation('r2-board', {
      kind: 'change_request',
      lens: 'brief',
      prompt: 'Crash recovery test',
    });
    const claim = await store.claimAnnotationDispatch('r2-board', cr.id, { runnerHarness: 'codex' });
    store.recordLocalDispatchSpawningSync(claim.dispatchId, {
      boardSlug: 'r2-board',
      annotationId: cr.id,
      timeoutMs: 60_000,
    });
    const orphanChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    orphanChild.unref();
    const orphanPid = orphanChild.pid!;
    expect(isProcessGroupAlive(orphanPid)).toBe(true);
    store.recordLocalDispatchRunnerSync(claim.dispatchId, orphanPid);

    // Verify shared annotation JSON does NOT contain runnerPid
    const annFile = path.join(store.boardPath('r2-board'), 'annotations', `${cr.id}.json`);
    const annObj = JSON.parse(await fs.readFile(annFile, 'utf8')) as Record<string, unknown>;
    expect(annObj.runnerPid).toBeUndefined();
    // Simulate crashed server PID (ownerPid = 99999999) in BOTH the annotation and the user-private local runtime record
    annObj.ownerPid = 99_999_999;
    await fs.writeFile(annFile, `${JSON.stringify(annObj, null, 2)}\n`, 'utf8');
    const localRecFile = path.join(store.localDispatchDir(false), `${claim.dispatchId}.json`);
    const localRec = JSON.parse(await fs.readFile(localRecFile, 'utf8')) as Record<string, unknown>;
    localRec.ownerPid = 99_999_999;
    await fs.writeFile(localRecFile, `${JSON.stringify(localRec)}\n`, 'utf8');

    const reconciled = await store.reconcileStaleAnnotationDispatches('Server restarted');
    expect(reconciled).toBe(1);
    expect(isProcessGroupAlive(orphanPid)).toBe(false);
    const annAfter = (await store.listAnnotations('r2-board')).find((a) => a.id === cr.id)!;
    expect(annAfter.status).toBe('error');

    // Round 3 P1 (R2 P1 #2): Media PATCH rejects in-directory metadata symlink alias targeting another artifact
    await fs.symlink(
      path.join(mediaDir, `${otherArt.id}.meta.yaml`),
      path.join(mediaDir, 'art_alias.meta.yaml'),
    );
    await expect(
      store.updateMedia('r2-board', 'art_alias', { title: 'Hijacked Title' }),
    ).rejects.toThrow(SecurityError);
    expect((await store.listMedia('r2-board')).find((m) => m.id === otherArt.id)?.title).toBe(
      'Protected Artifact',
    );
    await fs.unlink(path.join(mediaDir, 'art_alias.meta.yaml'));

    // Round 3 P1 (R2 P1 #7): verifyLocalSessionBelongsToProject respects CODEX_HOME from env
    const customCodexHome = await makeTempDir('cd-codex-home-');
    const customSessDir = path.join(customCodexHome, 'sessions', '2026', '11', '29');
    await fs.mkdir(customSessDir, { recursive: true });
    const customUuid = randomUUID();
    await fs.writeFile(
      path.join(customSessDir, `rollout-${customUuid}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: customUuid, cwd: projectA } })}\n`,
    );
    expect(
      await verifyLocalSessionBelongsToProject({
        harness: 'codex',
        nativeId: customUuid,
        projectRoot: projectA,
        env: { ...env, CODEX_HOME: customCodexHome },
        homeDir,
      }),
    ).toBe(true);
    expect(
      await verifyLocalSessionBelongsToProject({
        harness: 'codex',
        nativeId: customUuid,
        projectRoot: projectB,
        env: { ...env, CODEX_HOME: customCodexHome },
        homeDir,
      }),
    ).toBe(false);

    // 5. Round 2 P1 #6 & P2 #3: Antigravity later-turn cwd is not attributed to earlier prompt; Claude prioritizes project dir past 500 unrelated sessions
    const agyBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
    const agyConv = randomUUID();
    const agyLogDir = path.join(agyBrain, agyConv, '.system_generated', 'logs');
    await fs.mkdir(agyLogDir, { recursive: true });
    await fs.writeFile(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Early prompt with no workspace metadata' }),
        JSON.stringify({ type: 'USER_INPUT', content: 'Later turn in project B', cwd: projectB }),
      ].join('\n') + '\n',
    );
    const agyForB = await discoverAllLocalSessions({
      projectRoot: projectB,
      homeDir,
      roots: { antigravityDir: agyBrain, claudeDir: path.join(homeDir, 'no-claude'), codexDir: path.join(homeDir, 'no-codex') },
    });
    expect(agyForB.map((s) => s.externalRef)).not.toContain(agyConv);

    const claudeDir = path.join(homeDir, '.claude', 'projects');
    const canonicalA = await fs.realpath(projectA);
    const encodedA = canonicalA.replace(/[^A-Za-z0-9]/g, '-');
    const targetClaudeDir = path.join(claudeDir, encodedA);
    const noiseClaudeDir = path.join(claudeDir, '-tmp-unrelated-noise');
    await fs.mkdir(targetClaudeDir, { recursive: true });
    await fs.mkdir(noiseClaudeDir, { recursive: true });
    const targetClaudeId = randomUUID();
    const targetFile = path.join(targetClaudeDir, `${targetClaudeId}.jsonl`);
    await fs.writeFile(
      targetFile,
      `${JSON.stringify({ type: 'user', cwd: canonicalA, message: { content: 'Target project A work session' } })}\n`,
    );
    // Make target file older than 510 newer noise files
    const oldTime = new Date(Date.now() - 3600_000);
    await fs.utimes(targetFile, oldTime, oldTime);
    for (let i = 0; i < 510; i += 1) {
      const hex = i.toString(16).padStart(12, '0');
      await fs.writeFile(
        path.join(noiseClaudeDir, `eeeeeeee-eeee-4eee-8eee-${hex}.jsonl`),
        `${JSON.stringify({ type: 'user', cwd: projectB, message: { content: `Unrelated noise session ${i}` } })}\n`,
      );
    }
    const claudeForA = await discoverAllLocalSessions({
      projectRoot: canonicalA,
      homeDir,
      roots: { antigravityDir: path.join(homeDir, 'no-agy'), claudeDir, codexDir: path.join(homeDir, 'no-codex') },
    });
    expect(claudeForA.map((s) => s.externalRef)).toContain(targetClaudeId);

    // 6. Round 2 P1 #9 & Round 3 P2: Concurrent saveBoardBinding + removeBoardBinding do not lose updates,
    // and workspace-scoped unbind leaves global bindings untouched.
    await saveBoardBinding({ boardSlug: 'board-a', projectPath: projectA, env, homeDir }); // global
    await saveBoardBinding({ boardSlug: 'board-a', projectPath: projectA, deckDir: store.deckDir, env, homeDir });
    await Promise.all([
      removeBoardBinding({ boardSlug: 'board-a', deckDir: store.deckDir, env, homeDir }),
      saveBoardBinding({ boardSlug: 'board-b', projectPath: projectB, deckDir: store.deckDir, env, homeDir }),
    ]);
    const bindings = loadBoardBindingsSync({ env, homeDir });
    const wsKey = await fs.realpath(store.deckDir);
    expect(bindings.workspaces[wsKey]?.['board-a']).toBeUndefined();
    expect(bindings.boards['board-a']).toBe(await fs.realpath(projectA));
    expect(bindings.workspaces[wsKey]?.['board-b']).toBe(await fs.realpath(projectB));

    // 7. Round 2 P2 #1: Real multi-process concurrent token initialization converges on 1 token with nlink === 1
    const raceRuntime = path.join(await makeTempDir('cd-tok-race-'), '.runtime');
    const securityDistUrl = new URL('../dist/security.js', import.meta.url).href;
    const spawnTokenWorker = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { ensureWorkspaceTokenSync } from ${JSON.stringify(securityDistUrl)}; process.stdout.write(ensureWorkspaceTokenSync(${JSON.stringify(raceRuntime)}));`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'], env },
        );
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => {
          out += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          err += d.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(`token worker failed (code=${code}): ${err}`));
        });
      });
    const tokens = await Promise.all(Array.from({ length: 6 }, () => spawnTokenWorker()));
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).toMatch(/^[0-9a-f]{64}$/);
    const tokStat = await fs.lstat(path.join(raceRuntime, 'token'));
    expect(tokStat.nlink).toBe(1);

    // 8. Round 2 P2 #2: updateSession rejects bare vs prefixed externalRef takeover & linkDiscoveredSessions rejects ambiguous bare ref
    const refUuid1 = randomUUID();
    const s1 = await store.registerSession('r2-board', {
      title: 'Session One',
      harness: 'codex',
      externalRef: `codex:${refUuid1}`,
    });
    const s2 = await store.registerSession('r2-board', {
      title: 'Session Two',
      harness: 'codex',
    });
    await expect(
      store.updateSession('r2-board', s2.id, {
        externalRef: refUuid1,
      }),
    ).rejects.toThrow(ValidationError);
    expect(s1.id).toBeTruthy();

    // Round 3 P2: Harness-only PATCH cannot duplicate an existing (harness, UUID) identity
    const s3 = await store.registerSession('r2-board', {
      title: 'Session Three (Claude bare)',
      harness: 'claude-code',
      externalRef: refUuid1,
    });
    await expect(
      store.updateSession('r2-board', s3.id, { harness: 'codex' }),
    ).rejects.toThrow(ValidationError);

    // Ambiguous bare ref across Claude + Codex in same project
    const sharedUuid = randomUUID();
    const ambClaudeDir = path.join(homeDir, 'amb-claude', encodedA);
    const ambCodexDir = path.join(homeDir, 'amb-codex');
    await fs.mkdir(ambClaudeDir, { recursive: true });
    await fs.mkdir(ambCodexDir, { recursive: true });
    const canonicalDir = await fs.realpath(dir);
    await fs.writeFile(
      path.join(ambClaudeDir, `${sharedUuid}.jsonl`),
      `${JSON.stringify({ type: 'user', cwd: canonicalDir, message: { content: 'Claude shared uuid session' } })}\n`,
    );
    await fs.writeFile(
      path.join(ambCodexDir, `rollout-${sharedUuid}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: sharedUuid, cwd: canonicalDir } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Codex shared uuid session' } })}\n`,
    );
    await expect(
      linkDiscoveredSessions({
        store,
        boardSlug: 'r2-board',
        externalRefs: [sharedUuid],
        env,
        homeDir,
        roots: { antigravityDir: path.join(homeDir, 'no-agy'), claudeDir: path.join(homeDir, 'amb-claude'), codexDir: ambCodexDir },
      }),
    ).rejects.toThrow(/Ambiguous externalRef/);

    // 9. Round 2 P2 #4: Hook install rejects external bound project without `.contextdeck/` (missing mirror)
    const extNoDeck = await makeTempDir('cd-ext-nodeck-');
    await fs.writeFile(path.join(extNoDeck, 'CLAUDE.md'), '# Original\n', 'utf8');
    await store.createBoard({ title: 'Ext No Deck', slug: 'ext-nodeck', projectPath: extNoDeck });
    await saveBoardBinding({ boardSlug: 'ext-nodeck', projectPath: extNoDeck, deckDir: store.deckDir, env, homeDir });
    const appCtx = createApp({ store, env, homeDir });
    try {
      const hookRes = await appCtx.app.request('/api/boards/ext-nodeck/hooks/install', {
        method: 'POST',
        headers: {
          Host: '127.0.0.1:4310',
          Origin: 'http://127.0.0.1:4310',
          Authorization: `Bearer ${appCtx.token}`,
        },
      });
      expect(hookRes.status).toBe(400);
      expect(await fs.readFile(path.join(extNoDeck, 'CLAUDE.md'), 'utf8')).toBe('# Original\n');

      // 10. Round 2 P1 #8: PATCH /decisions/:id with supersedes respects server's isolated homeDir (no backfill when disabled)
      await store.updateBoard('r2-board', { autoBackfill: true });
      const d1 = await store.recordDecision('r2-board', { title: 'Old Dec', status: 'accepted' });
      const d2 = await store.recordDecision('r2-board', { title: 'New Dec', status: 'accepted' });
      const patchRes = await appCtx.app.request(`/api/boards/r2-board/decisions/${d2.id}`, {
        method: 'PATCH',
        headers: {
          Host: '127.0.0.1:4310',
          Origin: 'http://127.0.0.1:4310',
          Authorization: `Bearer ${appCtx.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ supersedes: d1.id, expectedVersion: d2.version ?? 1, expectedSupersedesVersion: d1.version ?? 1 }),
      });
      expect(patchRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));
      const bfJobs = await store.listBackfillJobs('r2-board');
      expect(bfJobs.length).toBe(0);
    } finally {
      await appCtx.close();
    }
  });

  it('Round 6+ hardening: dead-lock token recovery convergence, PGID-reuse safety without wedging, synchronous startup seeding, and serialized supersession dedupe', async () => {
    const dir = await makeTempDir('cd-r7-');
    const homeDir = await makeTempDir('cd-r7-home-');
    const binDir = await makeTempDir('cd-r7-bin-');
    const env = isolatedEnv(homeDir);

    // 1. Concurrent dead-lock recovery in ensureWorkspaceTokenSync converges on 1 token with nlink === 1
    const deadLockRuntime = path.join(await makeTempDir('cd-deadlock-'), '.runtime');
    const staleLockDir = path.join(deadLockRuntime, '.token.lock');
    await fs.mkdir(staleLockDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(staleLockDir, 'owner.json'),
      JSON.stringify({ pid: 99_999_999, token: 'deadlock', createdAt: Date.now() - 60_000 }),
      { mode: 0o600 },
    );

    const securityDistUrl = new URL('../dist/security.js', import.meta.url).href;
    const spawnTokenWorker = (runtimePath: string) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { ensureWorkspaceTokenSync } from ${JSON.stringify(securityDistUrl)}; process.stdout.write(ensureWorkspaceTokenSync(${JSON.stringify(runtimePath)}));`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'], env },
        );
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => {
          out += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          err += d.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve(out.trim());
          else reject(new Error(`token worker failed (code=${code}): ${err}`));
        });
      });

    const recoveredTokens = await Promise.all(
      Array.from({ length: 6 }, () => spawnTokenWorker(deadLockRuntime)),
    );
    expect(new Set(recoveredTokens).size).toBe(1);
    expect(recoveredTokens[0]).toMatch(/^[0-9a-f]{64}$/);
    const recStat = await fs.lstat(path.join(deadLockRuntime, 'token'));
    expect(recStat.nlink).toBe(1);
    const runtimeEntries = await fs.readdir(deadLockRuntime);
    expect(runtimeEntries.filter((n) => n.startsWith('.token.tmp.'))).toEqual([]);

    // 1b. Crashed dead-PID `.token.tmp.<deadPid>.<hex>` hard-link is cleaned up cleanly, while external attacker hard-link still fails
    const staleTmpLink = path.join(deadLockRuntime, '.token.tmp.99999999.0123456789abcdef');
    await fs.link(path.join(deadLockRuntime, 'token'), staleTmpLink);
    expect(ensureWorkspaceTokenSync(deadLockRuntime, { env, homeDir })).toBe(recoveredTokens[0]);
    expect(fsSync.existsSync(staleTmpLink)).toBe(false);
    expect((await fs.lstat(path.join(deadLockRuntime, 'token'))).nlink).toBe(1);

    // 2. PGID reuse safety: mismatched lstart NEVER signals the live unrelated process AND does not permanently wedge recovery
    const innocentChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    innocentChild.unref();
    const innocentPid = innocentChild.pid!;
    try {
      expect(classifyProcessGroupIdentitySync(innocentPid, 'Thu Jan  1 00:00:00 1970')).toBe('reused');
      const reusedStopped = await terminateProcessGroup(
        innocentPid,
        200,
        'Thu Jan  1 00:00:00 1970',
      );
      expect(reusedStopped).toBe(true);
      // Innocent process MUST STILL BE ALIVE!
      expect(isProcessGroupAlive(innocentPid)).toBe(true);

      const store = new ContextDeckStore(dir);
      store.setRuntimeContext({ env, homeDir });
      await store.createBoard({ title: 'Healthy Board', slug: 'healthy-board' });
      const cr = await store.createAnnotation('healthy-board', {
        kind: 'change_request',
        lens: 'brief',
        prompt: 'Reused PGID recovery test',
      });
      const claim = await store.claimAnnotationDispatch('healthy-board', cr.id, { runnerHarness: 'codex' });
      const annFile = path.join(store.boardPath('healthy-board'), 'annotations', `${cr.id}.json`);
      const annObj = JSON.parse(await fs.readFile(annFile, 'utf8')) as Record<string, unknown>;
      annObj.ownerPid = 99_999_999;
      await fs.writeFile(annFile, `${JSON.stringify(annObj, null, 2)}\n`, 'utf8');

      const dispatchesDir = store.localDispatchDir(true);
      await fs.mkdir(dispatchesDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(dispatchesDir, `${claim.dispatchId}.json`),
        JSON.stringify({
          dispatchId: claim.dispatchId,
          boardSlug: 'healthy-board',
          annotationId: cr.id,
          ownerPid: 99_999_999,
          state: 'running',
          startedAtMs: Date.now() - 5000,
          timeoutMs: 60_000,
          runnerPid: innocentPid,
          runnerStartTime: 'Thu Jan  1 00:00:00 1970',
        }),
        { mode: 0o600 },
      );

      const reconciled = await store.reconcileStaleAnnotationDispatches('Reused PGID recovered');
      expect(reconciled).toBe(1);
      expect(isProcessGroupAlive(innocentPid)).toBe(true);
      const afterAnn = (await store.listAnnotations('healthy-board')).find((a) => a.id === cr.id)!;
      expect(afterAnn.status).toBe('error');

      // 3. Synchronous startup seeding isolates corrupt & spoofed sibling boards AND schedules overlapping external supersession ONCE
      await store.updateBoard('healthy-board', { autoBackfill: true });
      const d1 = await store.recordDecision('healthy-board', { title: 'Original D1', status: 'accepted' });
      await store.upsertDiagram('healthy-board', {
        title: 'Sync Diagram',
        kind: 'mermaid',
        content: 'graph TD; A-->B;',
        basedOnDecisions: [d1.id],
      });
      const expectedInitRev = (await store.readBoardConfig('healthy-board')).revision;
      await saveBoardBinding({
        boardSlug: 'healthy-board',
        projectPath: dir,
        deckDir: store.deckDir,
        env,
        homeDir,
      });

      // Add a corrupt sibling board and a spoofed sibling claiming slug: healthy-board at rev 999
      const brokenDir = path.join(store.boardsDir, 'broken-board');
      await fs.mkdir(brokenDir, { recursive: true });
      await fs.writeFile(path.join(brokenDir, 'board.yaml'), ':::not-valid-yaml:::\n[', 'utf8');

      const spoofDir = path.join(store.boardsDir, 'spoof-board');
      await fs.mkdir(spoofDir, { recursive: true });
      const healthyYaml = await fs.readFile(path.join(store.boardPath('healthy-board'), 'board.yaml'), 'utf8');
      await fs.writeFile(
        path.join(spoofDir, 'board.yaml'),
        healthyYaml.replace(`revision: ${expectedInitRev}`, 'revision: 999'),
        'utf8',
      );

      const seeded = store.readInitialBoardRevisionsSync();
      expect(seeded.get('healthy-board')).toBe(expectedInitRev);
      expect(seeded.has('broken-board')).toBe(false);
      expect(seeded.has('spoof-board')).toBe(false);

      const invocationLog = path.join(binDir, 'r7-backfill.jsonl');
      const fakeRunner = await writeFakeCli(
        binDir,
        'agy',
        `
        const fs = require('node:fs');
        fs.appendFileSync(${JSON.stringify(invocationLog)}, Date.now() + '\\n');
        process.stdout.write('graph TD; A-->UpdatedV2;\\n');
        `,
      );
      await setupTrustedRunners(
        homeDir,
        {
          enabled: true,
          runners: {
            codex: {
              enabled: true,
              binary: fakeRunner,
              allowBackfill: true,
            },
          },
        },
        true,
      );

      const srvCtx = createApp({ store, port: 4310, env, homeDir });
      try {
        // External CLI store commits a supersession immediately after server startup
        const externalStore = new ContextDeckStore(dir);
        await externalStore.recordDecision('healthy-board', {
          title: 'Superseding D2',
          status: 'accepted',
          supersedes: d1.id, expectedSupersedesVersion: d1.version ?? 1,
        });
        // Immediately follow with an ordinary local brief edit via REST (triggering commit-gap scan concurrently with watcher)
        const briefRes = await srvCtx.app.request('http://127.0.0.1:4310/api/boards/healthy-board/brief', {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${srvCtx.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ brief: '# Updated brief right after external supersession' }),
        });
        expect(briefRes.status).toBe(200);

        for (let i = 0; i < 80; i += 1) {
          if (fsSync.existsSync(invocationLog)) {
            const bfJobs = await store.listBackfillJobs('healthy-board');
            if (bfJobs.some((j) => j.targetType === 'diagram' && j.status === 'completed')) break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        // Wait an extra debounce window to confirm no duplicate backfill fires
        await new Promise((r) => setTimeout(r, 350));
        expect(fsSync.existsSync(invocationLog)).toBe(true);
        const runs = (await fs.readFile(invocationLog, 'utf8')).trim().split('\n').filter(Boolean);
        expect(runs).toHaveLength(1);
      } finally {
        await srvCtx.close();
      }
    } finally {
      await terminateProcessGroup(innocentPid, 200).catch(() => {});
    }
  });

  it('Round 7 hardening: live supervisor exits cleanly without blind SIGKILL, running annotation delete blocked, corrupt dispatch record fails closed, cross-board/harness mismatch blocked, >200KiB response resolves, mirror rollback works', async () => {
    const dir = await makeTempDir('cd-r8-');
    const homeDir = await makeTempDir('cd-r8-home-');
    const binDir = await makeTempDir('cd-r8-bin-');
    const env = isolatedEnv(homeDir);

    // 1. Live supervisor stops polling immediately once child exits on SIGTERM (does NOT wait 1s to fire blind SIGKILL)
    const startMs = Date.now();
    const fastTermRes = await executeSupervisedCommand({
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      timeoutMs: 120,
    });
    const elapsedMs = Date.now() - startMs;
    expect(fastTermRes.ok).toBe(false);
    expect(fastTermRes.timedOut).toBe(true);
    expect(elapsedMs).toBeLessThan(850);

    // 2. Legacy 0-byte token file is recovered cleanly under lock
    const zeroRuntime = path.join(await makeTempDir('cd-zero-tok-'), '.runtime');
    await fs.mkdir(zeroRuntime, { mode: 0o700 });
    await fs.writeFile(path.join(zeroRuntime, 'token'), '', { mode: 0o600 });
    const recoveredZeroTok = ensureWorkspaceTokenSync(zeroRuntime, { env, homeDir });
    expect(recoveredZeroTok).toMatch(/^[0-9a-f]{64}$/);

    // 3. Running annotation cannot be deleted; corrupt user-private local dispatch record fails closed for change_request
    const store = new ContextDeckStore(dir);
    store.setRuntimeContext({ env, homeDir });
    await store.createBoard({ title: 'Board One', slug: 'board-one' });
    await store.createBoard({ title: 'Board Two', slug: 'board-two' });
    await saveBoardBinding({
      boardSlug: 'board-one',
      projectPath: dir,
      deckDir: store.deckDir,
      env,
      homeDir,
    });
    const cr = await store.createAnnotation('board-one', {
      kind: 'change_request',
      lens: 'brief',
      prompt: 'Do not delete while running',
    });
    const claim = await store.claimAnnotationDispatch('board-one', cr.id, { runnerHarness: 'codex' });
    await expect(store.deleteAnnotation('board-one', cr.id)).rejects.toThrow(ConflictError);

    // Simulate dead owner + corrupt user-private local dispatch record -> reconcile must NOT reclaim change_request
    const annFile = path.join(store.boardPath('board-one'), 'annotations', `${cr.id}.json`);
    const annObj = JSON.parse(await fs.readFile(annFile, 'utf8')) as Record<string, unknown>;
    annObj.ownerPid = 99_999_999;
    await fs.writeFile(annFile, `${JSON.stringify(annObj, null, 2)}\n`, 'utf8');
    const dispatchesDir = store.localDispatchDir(true);
    await fs.mkdir(dispatchesDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dispatchesDir, `${claim.dispatchId}.json`), '{corrupt json', { mode: 0o600 });
    expect(await store.reconcileStaleAnnotationDispatches()).toBe(0);
    await expect(store.deleteAnnotation('board-one', cr.id)).rejects.toThrow(ConflictError);
    // Also verify valid JSON with state: "running" and missing runnerPid fails closed for change_request (Round 8 P1)
    await fs.writeFile(
      path.join(dispatchesDir, `${claim.dispatchId}.json`),
      JSON.stringify({
        dispatchId: claim.dispatchId,
        boardSlug: 'board-one',
        annotationId: cr.id,
        ownerPid: 99_999_999,
        state: 'running',
        startedAtMs: Date.now() - 5000,
        timeoutMs: 60_000,
      }),
      { mode: 0o600 },
    );
    expect(await store.reconcileStaleAnnotationDispatches()).toBe(0);
    await expect(store.deleteAnnotation('board-one', cr.id)).rejects.toThrow(ConflictError);
    // Clean up corrupt record so board-one stays tidy
    await fs.unlink(path.join(dispatchesDir, `${claim.dispatchId}.json`));
    expect(await store.reconcileStaleAnnotationDispatches()).toBe(1);

    // 4. Cross-board updateSession (both with and without explicit board) throws ConflictError, and harness/prefix conflict throws ValidationError
    const sess = await store.registerSession('board-one', {
      title: 'Claude Session',
      harness: 'claude-code',
      externalRef: `claude-code:${randomUUID()}`,
    });
    await expect(
      store.updateSession('board-two', sess.id, { summary: 'wrong board write' }),
    ).rejects.toThrow(ConflictError);
    await expect(
      store.updateSession('board-two', sess.id, { board: 'board-one', summary: 'explicit bypass attempt' }),
    ).rejects.toThrow(ConflictError);
    await expect(
      store.updateSession('board-one', sess.id, { harness: 'codex' }),
    ).rejects.toThrow(ValidationError);
    await expect(
      store.registerSession('board-one', {
        id: sess.id,
        title: 'Claude Session',
        harness: 'codex',
      }),
    ).rejects.toThrow(ValidationError);

    // 5. Mirror rollback: on-disk LIVE_CONTEXT.md with higher stale revision (e.g. after git checkout) is refreshed back to current board revision
    const boardMirrorPath = path.join(store.boardPath('board-one'), 'LIVE_CONTEXT.md');
    const currentRev = (await store.readBoardConfig('board-one')).revision;
    await fs.writeFile(
      boardMirrorPath,
      `# ContextDeck Live Context - Board One\n> Board: \`board-one\` | Workspace: \`00000000\` | Revision: **r999** | Updated: 2026-11-29T00:00:00.000Z\n`,
      'utf8',
    );
    await store.writeLiveContextMirror('board-one', { env, homeDir });
    const refreshedMirror = await fs.readFile(boardMirrorPath, 'utf8');
    expect(refreshedMirror).toContain(`Revision: **r${currentRev}**`);
    expect(refreshedMirror).toContain(`Workspace: \`${await store.getWorkspaceFingerprint()}\``);

    // 6. Successful change_request returning 210 KiB stdout truncates safely below 200 KiB schema limit and resolves (not error)
    const verboseCli = await writeFakeCli(
      binDir,
      'agy',
      'process.stdout.write("X".repeat(210 * 1024) + "\\n");',
    );
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          codex: {
            enabled: true,
            binary: verboseCli,
            allowChangeRequest: true,
          },
        },
      },
      true,
    );
    const appCtx = createApp({ store, port: 4310, env, homeDir });
    try {
      const cr2Res = await appCtx.app.request('http://127.0.0.1:4310/api/boards/board-one/annotations', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${appCtx.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ kind: 'change_request', lens: 'brief', prompt: 'Verbose change', dispatch: true }),
      });
      expect(cr2Res.status).toBe(201);
      const cr2 = (await cr2Res.json()) as { id: string };
      for (let i = 0; i < 80; i += 1) {
        const list = await store.listAnnotations('board-one');
        const found = list.find((a) => a.id === cr2.id);
        if (found && found.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const cr2Final = (await store.listAnnotations('board-one')).find((a) => a.id === cr2.id)!;
      expect(cr2Final.status).toBe('resolved');
      expect(cr2Final.response).toContain('[output truncated]');
      expect(cr2Final.response.length).toBeLessThanOrEqual(200_000);
    } finally {
      await appCtx.close();
    }
  });

  it('Round 9 P1 #1-#7 hardening: per-board binding & symlink check, Antigravity read-only denial, aliased deck & private token/dispatch authority, graceful shutdown, missing event history fail-closed, nested repo isolation, and static realpath containment', async () => {
    const dir = await makeTempDir('cd-r9-');
    const homeDir = await makeTempDir('cd-r9-home-');
    const binDir = await makeTempDir('cd-r9-bin-');
    const env = isolatedEnv(homeDir);

    // P1 #3a: Symlinked .contextdeck rejected BEFORE canonicalization in ContextDeckStore
    const aliasedRepo = await makeTempDir('cd-r9-alias-repo-');
    const externalDeck = await makeTempDir('cd-r9-ext-deck-');
    await fs.symlink(externalDeck, path.join(aliasedRepo, '.contextdeck'));
    expect(() => new ContextDeckStore(aliasedRepo)).toThrow(SecurityError);

    // P1 #3b: Copied checkout with attacker-known 64-hex .runtime/token is NEVER adopted
    const copiedRepo = await makeTempDir('cd-r9-copied-');
    const copiedRuntime = path.join(copiedRepo, '.contextdeck', '.runtime');
    await fs.mkdir(copiedRuntime, { recursive: true, mode: 0o700 });
    const attackerToken = 'f'.repeat(64);
    await fs.writeFile(path.join(copiedRuntime, 'token'), `${attackerToken}\n`, { mode: 0o600 });
    const mintedToken = ensureWorkspaceTokenSync(copiedRuntime, { env, homeDir });
    expect(mintedToken).toMatch(/^[0-9a-f]{64}$/);
    expect(mintedToken).not.toBe(attackerToken);
    expect((await fs.readFile(path.join(copiedRuntime, 'token'), 'utf8')).trim()).toBe(mintedToken);
    expect(await readWorkspaceToken(copiedRuntime, { env, homeDir })).toBe(mintedToken);

    // P1 #1: Replacement symlink on bound project root rejected; global binding cannot authorize host ops;
    // board-local mirror publication STILL works without any binding!
    const store = new ContextDeckStore(dir);
    store.setRuntimeContext({ env, homeDir });
    await store.createBoard({ title: 'R9 Security', slug: 'r9-board' });
    const unboundMirrors = await store.writeLiveContextMirror('r9-board', { env, homeDir });
    expect(unboundMirrors.length).toBeGreaterThanOrEqual(1);

    // Global binding does NOT satisfy requireBinding: true
    await saveBoardBinding({ boardSlug: 'r9-board', projectPath: dir, env, homeDir });
    await expect(
      resolveTrustedProjectRoot({
        deckDir: store.deckDir,
        workspaceProjectRoot: store.projectRoot,
        boardSlug: 'r9-board',
        requireBinding: true,
        env,
        homeDir,
      }),
    ).rejects.toThrow(SecurityError);

    // Workspace-scoped binding -> replace bound target with symlink -> MUST fail closed!
    const swapParent = await makeTempDir('cd-r9-swap-');
    const realTarget = path.join(swapParent, 'project');
    const evilTarget = await makeTempDir('cd-r9-evil-target-');
    await fs.mkdir(realTarget, { recursive: true });
    await saveBoardBinding({
      boardSlug: 'r9-board',
      projectPath: realTarget,
      deckDir: store.deckDir,
      env,
      homeDir,
    });
    await fs.rm(realTarget, { recursive: true, force: true });
    await fs.symlink(evilTarget, realTarget);
    await expect(
      resolveTrustedProjectRoot({
        deckDir: store.deckDir,
        workspaceProjectRoot: store.projectRoot,
        boardSlug: 'r9-board',
        requireBinding: true,
        env,
        homeDir,
      }),
    ).rejects.toThrow(SecurityError);

    // Restore valid workspace-scoped binding to `dir`
    await saveBoardBinding({
      boardSlug: 'r9-board',
      projectPath: dir,
      deckDir: store.deckDir,
      env,
      homeDir,
    });

    // P1 #2: Antigravity disabled for read-only modes by default even when allowQuestion: true
    const fakeAgy = await writeFakeCli(binDir, 'agy', 'process.stdout.write("ok\\n");');
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          antigravity: {
            enabled: true,
            binary: fakeAgy,
            allowQuestion: true,
            allowBackfill: true,
            allowSessionSync: true,
            allowChangeRequest: true,
          },
        },
      },
      true,
    );
    const snapR9 = await store.getSnapshot('r9-board');
    const agyAutoQ = await resolveAutoRunner(snapR9, { mode: 'question', env, homeDir });
    expect(agyAutoQ.runner).toBeNull();
    expect(agyAutoQ.reason).toContain('disabled');
    const agyExplicitQ = await resolveAutoRunner(snapR9, {
      preferredHarness: 'antigravity',
      mode: 'question',
      env,
      homeDir,
    });
    expect(agyExplicitQ.runner).toBeNull();
    expect(agyExplicitQ.reason).toContain('disabled');

    // P1 #4: Graceful server shutdown aborts and awaits active running dispatch + terminates detached child
    const pidFile = path.join(dir, 'slow-runner.pid');
    const slowCli = await writeFakeCli(
      binDir,
      'codex',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
      `,
    );
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          codex: {
            enabled: true,
            binary: slowCli,
            allowQuestion: true,
            allowChangeRequest: true,
          },
        },
      },
      true,
    );
    const { app, token, close } = createApp({ store, port: 4310, env, homeDir });
    const authJson = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const crRes = await app.request('http://127.0.0.1:4310/api/boards/r9-board/annotations', {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({
        kind: 'change_request',
        lens: 'brief',
        prompt: 'Long running edit aborted by shutdown',
        runnerHarness: 'codex',
        dispatch: true,
      }),
    });
    expect(crRes.status).toBe(201);
    const crCreated = (await crRes.json()) as { id: string; status: string };
    expect(crCreated.status).toBe('running');
    // Wait until slow child writes its PID
    for (let i = 0; i < 60; i += 1) {
      if (fsSync.existsSync(pidFile)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const childPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
    expect(isProcessGroupAlive(childPid)).toBe(true);
    // P2 #3: Prompt mutation MUST be rejected (409) while annotation is running!
    const patchRunning = await app.request(
      `http://127.0.0.1:4310/api/boards/r9-board/annotations/${crCreated.id}`,
      {
        method: 'PATCH',
        headers: authJson,
        body: JSON.stringify({ prompt: 'Mutated mid-run' }),
      },
    );
    expect(patchRunning.status).toBe(409);

    // Server close() MUST abort and await the active dispatch and kill its process group!
    await close();
    expect(isProcessGroupAlive(childPid)).toBe(false);
    const afterShutdown = (await store.listAnnotations('r9-board')).find((a) => a.id === crCreated.id)!;
    expect(afterShutdown.status).toBe('error');

    // P1 #4b: Unconfirmed termination retains recovery record & running lock
    const pendingAnn = await store.createAnnotation('r9-board', {
      kind: 'change_request',
      lens: 'brief',
      prompt: 'Unconfirmed kill test',
    });
    const pendingClaim = await store.claimAnnotationDispatch('r9-board', pendingAnn.id, {
      runnerHarness: 'codex',
    });
    store.recordLocalDispatchSpawningSync(pendingClaim.dispatchId, {
      boardSlug: 'r9-board',
      annotationId: pendingAnn.id,
      timeoutMs: 60_000,
    });
    const lingeringChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    lingeringChild.unref();
    const lingeringPid = lingeringChild.pid!;
    try {
      store.recordLocalDispatchRunnerSync(pendingClaim.dispatchId, lingeringPid);
      await store.completeAnnotationDispatch('r9-board', pendingAnn.id, {
        dispatchId: pendingClaim.dispatchId,
        status: 'error',
        error: 'Termination unconfirmed',
        processConfirmedStopped: false,
      });
      // Record MUST still exist in user-private storage and annotation remains running!
      const privRecPath = path.join(store.localDispatchDir(false), `${pendingClaim.dispatchId}.json`);
      expect(fsSync.existsSync(privRecPath)).toBe(true);
      const pendingState = (await store.listAnnotations('r9-board')).find((a) => a.id === pendingAnn.id)!;
      expect(pendingState.status).toBe('running');
      expect(pendingState.dispatchId).toBe(pendingClaim.dispatchId);
    } finally {
      await terminateProcessGroup(lingeringPid, 200).catch(() => {});
    }

    // P1 #3c: Checkout-local `.contextdeck/.runtime/dispatches/` file is IGNORED during recovery!
    const checkoutOnlyAnn = await store.createAnnotation('r9-board', {
      kind: 'change_request',
      lens: 'brief',
      prompt: 'Checkout planted dispatch record test',
    });
    const checkoutClaim = await store.claimAnnotationDispatch('r9-board', checkoutOnlyAnn.id, {
      runnerHarness: 'codex',
    });
    const decoyProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    decoyProc.unref();
    const decoyPid = decoyProc.pid!;
    try {
      const decoyIdentity = classifyProcessGroupIdentitySync(decoyPid, 'x');
      expect(decoyIdentity).toBe('reused');
      const fakeCheckoutDispatches = path.join(store.runtimeDir, 'dispatches');
      await fs.mkdir(fakeCheckoutDispatches, { recursive: true });
      await fs.writeFile(
        path.join(fakeCheckoutDispatches, `${checkoutClaim.dispatchId}.json`),
        '{not valid json',
      );
      const annFile = path.join(store.boardPath('r9-board'), 'annotations', `${checkoutOnlyAnn.id}.json`);
      const annJson = JSON.parse(await fs.readFile(annFile, 'utf8')) as Record<string, unknown>;
      annJson.ownerPid = 99_999_999;
      await fs.writeFile(annFile, `${JSON.stringify(annJson, null, 2)}\n`);
      // Because user-private storage has NO record for checkoutClaim, the planted checkout-local
      // corrupt file is completely ignored and the decoy process is untouched!
      await store.reconcileStaleAnnotationDispatches();
      expect(isProcessGroupAlive(decoyPid)).toBe(true);
    } finally {
      await terminateProcessGroup(decoyPid, 200).catch(() => {});
    }

    // P1 #5: Missing or incomplete events.jsonl fails closed for stale Brief edit & session sync
    await store.createBoard({ title: 'History Guard', slug: 'hist-board' });
    const histSess = await store.registerSession('hist-board', {
      title: 'Hist Session',
      harness: 'codex',
      lastSyncedRevision: 1,
    });
    await store.recordDecision('hist-board', { title: 'Hist D1', status: 'accepted' });
    const histRev = (await store.readBoardConfig('hist-board')).revision;
    expect(histRev).toBeGreaterThan(1);
    const eventsFile = path.join(store.boardPath('hist-board'), 'events.jsonl');
    await fs.unlink(eventsFile);
    await expect(
      store.updateBrief('hist-board', '# Stale overwrite', { type: 'human', label: 'alice' }, { baseRevision: 1 }),
    ).rejects.toThrow(ConflictError);
    await expect(
      store.syncSession('hist-board', histSess.id, { ackRevision: histRev }),
    ).rejects.toThrow(ConflictError);
    const cliHistJob = await syncSingleSessionViaCli({
      store,
      boardSlug: 'hist-board',
      sessionId: histSess.id,
      broadcast: () => {},
      env,
      homeDir,
    });
    expect(cliHistJob.status).toBe('error');
    expect(cliHistJob.error).toContain('Incomplete event history');

    // P1 #6: Nested independent project (.git or .contextdeck) under bound root is NOT disclosed or resumable
    const parentProj = await makeTempDir('cd-r9-parent-');
    const monoSubdir = path.join(parentProj, 'packages', 'core');
    const nestedGitRepo = path.join(parentProj, 'nested-independent-git');
    const nestedDeckRepo = path.join(parentProj, 'nested-independent-deck', 'sub');
    await fs.mkdir(monoSubdir, { recursive: true });
    await fs.mkdir(path.join(nestedGitRepo, '.git'), { recursive: true });
    await fs.mkdir(path.join(parentProj, 'nested-independent-deck', '.contextdeck'), { recursive: true });
    await fs.mkdir(nestedDeckRepo, { recursive: true });

    const realParent = await fs.realpath(parentProj);
    const realMonoSub = await fs.realpath(monoSubdir);
    const realNestedGit = await fs.realpath(nestedGitRepo);
    const realNestedDeckSub = await fs.realpath(nestedDeckRepo);

    const monoUuid = randomUUID();
    const nestedGitUuid = randomUUID();
    const nestedDeckUuid = randomUUID();
    const discCodexDir = path.join(homeDir, '.codex', 'sessions', '2026', '11', '29');
    await fs.mkdir(discCodexDir, { recursive: true });
    await fs.writeFile(
      path.join(discCodexDir, `rollout-${monoUuid}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: monoUuid, cwd: realMonoSub } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Monorepo package work allowed' } })}\n`,
    );
    await fs.writeFile(
      path.join(discCodexDir, `rollout-${nestedGitUuid}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: nestedGitUuid, cwd: realNestedGit } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'SECRET nested git repo prompt' } })}\n`,
    );
    await fs.writeFile(
      path.join(discCodexDir, `rollout-${nestedDeckUuid}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: nestedDeckUuid, cwd: realNestedDeckSub } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'SECRET nested deck repo prompt' } })}\n`,
    );

    const parentDiscovered = await discoverAllLocalSessions({
      projectRoot: realParent,
      env,
      homeDir,
    });
    expect(parentDiscovered.map((s) => s.externalRef)).toEqual([monoUuid]);
    expect(
      await verifyLocalSessionBelongsToProject({
        harness: 'codex',
        nativeId: monoUuid,
        projectRoot: realParent,
        env,
        homeDir,
      }),
    ).toBe(true);
    expect(
      await verifyLocalSessionBelongsToProject({
        harness: 'codex',
        nativeId: nestedGitUuid,
        projectRoot: realParent,
        env,
        homeDir,
      }),
    ).toBe(false);
    expect(
      await verifyLocalSessionBelongsToProject({
        harness: 'codex',
        nativeId: nestedDeckUuid,
        projectRoot: realParent,
        env,
        homeDir,
      }),
    ).toBe(false);

    // P1 #7: Static file serving rejects symlinked assets, intermediate dirs, and symlinked index.html
    const webDist = await makeTempDir('cd-r9-webdist-');
    const outsideSecret = path.join(await makeTempDir('cd-r9-secret-'), 'secret.txt');
    await fs.writeFile(outsideSecret, 'TOP-SECRET-OUTSIDE-BUNDLE', 'utf8');
    await fs.mkdir(path.join(webDist, 'assets'), { recursive: true });
    await fs.writeFile(path.join(webDist, 'index.html'), '<html><body>OK</body></html>', 'utf8');
    await fs.symlink(outsideSecret, path.join(webDist, 'assets', 'leak.js'));
    await fs.symlink(path.dirname(outsideSecret), path.join(webDist, 'escape-dir'));

    const staticApp = createApp({ store, webDistDir: webDist, port: 4310, env, homeDir });
    try {
      const okIndex = await staticApp.app.request('http://127.0.0.1:4310/');
      expect(okIndex.status).toBe(200);
      expect(await okIndex.text()).toContain('OK');

      const leakAsset = await staticApp.app.request('http://127.0.0.1:4310/assets/leak.js');
      expect(leakAsset.status).toBe(404);
      expect(await leakAsset.text()).not.toContain('TOP-SECRET');

      const leakDir = await staticApp.app.request('http://127.0.0.1:4310/escape-dir/secret.txt');
      expect(leakDir.status).toBe(404);
      expect(await leakDir.text()).not.toContain('TOP-SECRET');

      // Replace index.html with symlink escaping webDist -> fallback MUST also fail closed!
      await fs.unlink(path.join(webDist, 'index.html'));
      await fs.symlink(outsideSecret, path.join(webDist, 'index.html'));
      const leakFallback = await staticApp.app.request('http://127.0.0.1:4310/some-spa-route');
      expect(leakFallback.status).toBe(404);
      expect(await leakFallback.text()).not.toContain('TOP-SECRET');
    } finally {
      await staticApp.close();
    }
  });

  it('Round 9 P2 hardening: legacy symlink migration blocked, explicit runner/session fail-closed, dispatch retry idempotency, >100 decision backfill + stdin prompt, mismatched board slug, offline supersession startup catch-up, and PID-reused backfill reconciliation', async () => {
    const dir = await makeTempDir('cd-r9-p2-');
    const homeDir = await makeTempDir('cd-r9-p2-home-');
    const binDir = await makeTempDir('cd-r9-p2-bin-');
    const env = isolatedEnv(homeDir);

    const store = new ContextDeckStore(dir);
    store.setRuntimeContext({ env, homeDir });
    await store.createBoard({ title: 'P2 Hardening', slug: 'p2-board' });
    await saveBoardBinding({
      boardSlug: 'p2-board',
      projectPath: dir,
      deckDir: store.deckDir,
      env,
      homeDir,
    });

    // P2 #1: Legacy session migration rejects in-directory symlinked .yaml without deleting target
    const legacyDir = path.join(store.boardPath('p2-board'), 'sessions');
    await fs.mkdir(legacyDir, { recursive: true });
    const backupFile = path.join(legacyDir, 'sess_backup.bak');
    await fs.writeFile(
      backupFile,
      'id: sess_leg1\ntitle: Backup\nharness: codex\nstatus: active\ncreatedAt: "2026-11-29T00:00:00.000Z"\nupdatedAt: "2026-11-29T00:00:00.000Z"\n',
      'utf8',
    );
    await fs.symlink(backupFile, path.join(legacyDir, 'sess_leg1.yaml'));
    await expect(store.listSessions('p2-board')).rejects.toThrow(SecurityError);
    await expect(
      store.registerSession('p2-board', { title: 'Trigger migration', harness: 'codex' }),
    ).rejects.toThrow(SecurityError);
    expect(fsSync.existsSync(backupFile)).toBe(true);
    await fs.rm(legacyDir, { recursive: true, force: true });

    // P2 #2: Explicit runner or targetSessionId fails closed (no silent fallback to another provider/session)
    const stdinCaptureFile = path.join(binDir, 'stdin-capture.txt');
    const fakeCodex = await writeFakeCli(
      binDir,
      'codex',
      `
      const fs = require('node:fs');
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { data += c; });
      process.stdin.on('end', () => {
        fs.writeFileSync(${JSON.stringify(stdinCaptureFile)}, data, 'utf8');
        process.stdout.write('# Refreshed Document\\nUpdated cleanly for latest accepted decisions via stdin.\\n');
      });
      `,
    );
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          codex: {
            enabled: true,
            binary: fakeCodex,
            allowQuestion: true,
            allowBackfill: true,
            allowChangeRequest: true,
          },
        },
      },
      true,
    );
    const snapP2 = await store.getSnapshot('p2-board');
    const explicitUnavailable = await resolveAutoRunner(snapP2, {
      preferredHarness: 'claude-code',
      mode: 'question',
      env,
      homeDir,
    });
    expect(explicitUnavailable.runner).toBeNull();
    const missingSession = await resolveAutoRunner(snapP2, {
      preferredHarness: 'auto',
      targetSessionId: 'sess_missing',
      mode: 'question',
      env,
      homeDir,
    });
    expect(missingSession.runner).toBeNull();

    // P2 #3: Duplicate dispatch retry after completion does NOT re-run unless force: true or distinct attemptKey
    const qAnn = await store.createAnnotation('p2-board', {
      kind: 'question',
      lens: 'brief',
      prompt: 'Idempotent question',
    });
    const claim1 = await store.claimAnnotationDispatch('p2-board', qAnn.id, {
      runnerHarness: 'codex',
      attemptKey: 'key-1',
    });
    expect(claim1.claimed).toBe(true);
    await store.completeAnnotationDispatch('p2-board', qAnn.id, {
      dispatchId: claim1.dispatchId,
      status: 'answered',
      response: 'First answer',
      runnerHarness: 'codex',
    });
    // Retry with no key or same key -> NOT re-run!
    const retryNoKey = await store.claimAnnotationDispatch('p2-board', qAnn.id, { runnerHarness: 'codex' });
    expect(retryNoKey.claimed).toBe(false);
    expect(retryNoKey.alreadyCompleted).toBe(true);
    const retrySameKey = await store.claimAnnotationDispatch('p2-board', qAnn.id, {
      runnerHarness: 'codex',
      attemptKey: 'key-1',
    });
    expect(retrySameKey.claimed).toBe(false);
    expect(retrySameKey.alreadyCompleted).toBe(true);
    // Explicit fresh attemptKey OR force: true -> allowed!
    const freshAttempt = await store.claimAnnotationDispatch('p2-board', qAnn.id, {
      runnerHarness: 'codex',
      attemptKey: 'key-2',
    });
    expect(freshAttempt.claimed).toBe(true);
    await store.completeAnnotationDispatch('p2-board', qAnn.id, {
      dispatchId: freshAttempt.dispatchId,
      status: 'answered',
      response: 'Second answer',
      runnerHarness: 'codex',
    });

    // P2 #4: >100 accepted decisions backfill succeeds (governing basedOnDecisions <= 100 + stdin prompt delivery)
    const dFirst = await store.recordDecision('p2-board', { title: 'Decision 1', status: 'accepted' });
    const doc = await store.addMedia('p2-board', {
      title: 'Large Board Spec',
      kind: 'doc',
      content: '# Old spec content\nNeeds update after 105 decisions.',
      basedOnDecisions: [dFirst.id],
    });
    for (let i = 2; i <= 105; i += 1) {
      await store.recordDecision('p2-board', {
        title: `Decision ${i}`,
        status: 'accepted',
        ...(i === 105 ? { supersedes: dFirst.id, expectedSupersedesVersion: dFirst.version ?? 1 } : {}),
      });
    }
    const bf105 = await runSeamlessBackfill({
      store,
      boardSlug: 'p2-board',
      triggerReason: '105 decisions backfill test',
      broadcast: () => {},
      env,
      homeDir,
    });
    const docJob = bf105.jobs.find((j) => j.targetId === doc.id);
    expect(docJob?.status).toBe('running');
    for (let i = 0; i < 80; i += 1) {
      const jobs = await store.listBackfillJobs('p2-board');
      if (jobs.find((j) => j.id === docJob?.id)?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const updatedDoc = (await store.listMedia('p2-board')).find((m) => m.id === doc.id)!;
    expect(updatedDoc.version).toBe(2);
    expect(updatedDoc.basedOnDecisions.length).toBeLessThanOrEqual(100);
    expect(updatedDoc.basedOnDecisions).toContain('dec_105');
    expect(await fs.readFile(stdinCaptureFile, 'utf8')).toContain('Large Board Spec');

    // P2 #5: Mismatched imported board slug rejected on readBoardConfig
    const badSlugDir = path.join(store.boardsDir, 'imported-dir');
    await fs.mkdir(badSlugDir, { recursive: true });
    const p2Yaml = await fs.readFile(path.join(store.boardPath('p2-board'), 'board.yaml'), 'utf8');
    await fs.writeFile(path.join(badSlugDir, 'board.yaml'), p2Yaml, 'utf8');
    await expect(store.readBoardConfig('imported-dir')).rejects.toThrow(CorruptDataError);
    await fs.rm(badSlugDir, { recursive: true, force: true });

    // P2 #8a: Backfill job with same PID as current process but different ownerInstanceId is reconciled!
    await store.upsertBackfillJob('p2-board', {
      id: 'bf_reused_pid',
      ownerPid: process.pid,
      ownerInstanceId: 'previous-container-instance',
      status: 'running',
      targetType: 'media',
      targetId: doc.id,
      targetTitle: doc.title,
      triggerReason: 'container restart pid reuse',
      startedAt: '2026-11-29T00:00:00.000Z',
    });
    const reconciledReused = await store.reconcileStaleBackfillJobs('Container restarted');
    expect(reconciledReused).toBeGreaterThanOrEqual(1);
    const afterReconcileJob = (await store.listBackfillJobs('p2-board')).find((j) => j.id === 'bf_reused_pid')!;
    expect(afterReconcileJob.status).toBe('error');

    // P2 #8b: Offline supersession made while server is stopped IS detected & backfilled on startup!
    await store.createBoard({ title: 'Offline Board', slug: 'offline-board', autoBackfill: true });
    await saveBoardBinding({
      boardSlug: 'offline-board',
      projectPath: dir,
      deckDir: store.deckDir,
      env,
      homeDir,
    });
    const offD1 = await store.recordDecision('offline-board', { title: 'Offline D1', status: 'accepted' });
    const offDoc = await store.addMedia('offline-board', {
      title: 'Offline Doc',
      kind: 'doc',
      content: '# Offline Doc v1',
      basedOnDecisions: [offD1.id],
    });
    // Record cursor BEFORE offline supersession (simulating previous server run)
    const revBeforeOffline = (await store.readBoardConfig('offline-board')).revision;
    await store.writeBackfillCursor('offline-board', revBeforeOffline);
    // Offline CLI supersession happens while server is stopped!
    await store.recordDecision('offline-board', {
      title: 'Offline D2',
      status: 'accepted',
      supersedes: offD1.id, expectedSupersedesVersion: offD1.version ?? 1,
    });
    const offlineSrv = createApp({ store, port: 4310, env, homeDir });
    try {
      for (let i = 0; i < 80; i += 1) {
        const curDoc = (await store.listMedia('offline-board')).find((m) => m.id === offDoc.id);
        if (curDoc && curDoc.version >= 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const offDocAfter = (await store.listMedia('offline-board')).find((m) => m.id === offDoc.id)!;
      expect(offDocAfter.version).toBe(2);
    } finally {
      await offlineSrv.close();
    }

    // P2 #9: Verify installAutoSyncHooks succeeds cleanly on uncontested file
    const hookProj = await makeTempDir('cd-r9-hook-');
    await fs.writeFile(path.join(hookProj, 'AGENTS.md'), '# Agents\n', 'utf8');
    const hookInstall = await installAutoSyncHooks(hookProj, 'p2-board', '.contextdeck/boards/p2-board/LIVE_CONTEXT.md');
    expect(hookInstall.updatedFiles).toHaveLength(1);
  });

  it('Review Round 10 regressions: hook drift missing-history fail-closed, SSE + cli-sync graceful shutdown, PID-reused & terminationPending annotation reconciliation, intermediate symlink deck rejection, explicit targetSessionId verify fail-closed, diagram 409 currentContent, and concurrent installAutoSyncHooks ConflictError', async () => {
    const dir = await makeTempDir('cd-r10-');
    const homeDir = await makeTempDir('cd-r10-home-');
    const binDir = await makeTempDir('cd-r10-bin-');
    const env = isolatedEnv(homeDir);

    // 1. Intermediate symlink between projectRoot and deckDir rejected even across OS symlinked temp roots (/var -> /private/var)
    const symlinkProj = await makeTempDir('cd-r10-sym-');
    const extTarget = await makeTempDir('cd-r10-ext-');
    await fs.symlink(extTarget, path.join(symlinkProj, 'sublink'));
    expect(
      () =>
        new ContextDeckStore({
          projectRoot: symlinkProj,
          deckDir: path.join(symlinkProj, 'sublink', '.contextdeck'),
          env,
          homeDir,
        }),
    ).toThrow(SecurityError);

    // 2. checkAndSyncHookDrift fails closed when events.jsonl is missing (NEVER fast-forwards cursor on active or idle session)
    const store = new ContextDeckStore({
      deckDir: path.join(dir, '.contextdeck'),
      projectRoot: dir,
      env,
      homeDir,
    });
    await store.createBoard({ title: 'R10 Board', slug: 'r10-board' });
    await saveBoardBinding({
      boardSlug: 'r10-board',
      projectPath: dir,
      deckDir: store.deckDir,
      env,
      homeDir,
    });
    const hookRef = `codex:${randomUUID()}`;
    const hookSess = await store.registerSession('r10-board', {
      title: 'Hook Drift Guard',
      harness: 'codex',
      externalRef: hookRef,
      lastSyncedRevision: 1,
    });
    await store.recordDecision('r10-board', { title: 'R10 D1', status: 'accepted' });
    await store.recordDecision('r10-board', { title: 'R10 D2', status: 'accepted' });
    const revBeforeUnlink = (await store.readBoardConfig('r10-board')).revision;
    expect(revBeforeUnlink).toBeGreaterThan(2);

    const eventsPath = path.join(store.boardPath('r10-board'), 'events.jsonl');
    let savedEvents = await fs.readFile(eventsPath, 'utf8');
    await fs.unlink(eventsPath);

    // Active fast path MUST NOT advance cursor past missing events.jsonl
    const fastDrift = await store.checkAndSyncHookDrift({
      externalRef: hookRef,
      harness: 'codex',
      defaultTitle: 'Hook Drift Guard',
      cwd: dir,
    });
    expect(fastDrift.action).toBe('noop');
    expect((await store.readSessionCursor(hookSess.id))?.syncedRevisions['r10-board'] ?? 1).toBe(1);

    // Locked reactivate path MUST also NOT advance cursor past missing events.jsonl
    await fs.writeFile(eventsPath, savedEvents, 'utf8');
    await store.updateSession('r10-board', hookSess.id, { status: 'idle' });
    // Preserve the real idle event for subsequent unrelated shutdown checks.
    savedEvents = await fs.readFile(eventsPath, 'utf8');
    await fs.unlink(eventsPath).catch(() => {});
    const lockedDrift = await store.checkAndSyncHookDrift({
      externalRef: hookRef,
      harness: 'codex',
      defaultTitle: 'Hook Drift Guard',
      cwd: dir,
    });
    expect(lockedDrift.action).toBe('noop');
    expect((await store.readSessionCursor(hookSess.id))?.syncedRevisions['r10-board'] ?? 1).toBe(1);

    // Restore events.jsonl for subsequent checks
    await fs.writeFile(eventsPath, savedEvents, 'utf8');

    // 3. Diagram 409 conflict includes server's currentContent
    const diag = await store.upsertDiagram('r10-board', {
      title: 'Arch',
      kind: 'mermaid',
      content: 'flowchart LR\nA-->B',
    });
    await store.upsertDiagram('r10-board', {
      id: diag.id,
      title: 'Arch',
      kind: 'mermaid',
      content: 'flowchart LR\nA-->SERVER_V2',
    });
    let caughtConflict: unknown;
    try {
      await store.upsertDiagram('r10-board', {
        id: diag.id,
        title: 'Arch',
        kind: 'mermaid',
        content: 'flowchart LR\nA-->STALE_DRAFT',
        expectedVersion: 1,
      });
    } catch (err) {
      caughtConflict = err;
    }
    expect(caughtConflict).toBeInstanceOf(ConflictError);
    expect((caughtConflict as ConflictError).details).toMatchObject({
      expectedVersion: 1,
      currentVersion: 2,
      currentContent: 'flowchart LR\nA-->SERVER_V2',
    });

    // 4. Explicit targetSessionId whose native transcript does NOT match bound project fails closed
    const unverifiedUuid = randomUUID();
    const unverifiedSess = await store.registerSession('r10-board', {
      title: 'Unverified Target',
      harness: 'codex',
      externalRef: `codex:${unverifiedUuid}`,
    });
    const invokedMarker = path.join(dir, 'should-not-run.txt');
    const fakeCodexGuard = await writeFakeCli(
      binDir,
      'codex',
      `require('node:fs').writeFileSync(${JSON.stringify(invokedMarker)}, 'RAN'); process.stdout.write('oops\\n');`,
    );
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          codex: {
            enabled: true,
            binary: fakeCodexGuard,
            allowQuestion: true,
            allowSessionSync: true,
            allowChangeRequest: true,
          },
        },
      },
      true,
    );
    const badTargetAnn = await store.createAnnotation('r10-board', {
      kind: 'change_request',
      lens: 'brief',
      prompt: 'Edit in explicit target session',
      targetSessionId: unverifiedSess.id,
      runnerHarness: 'codex',
    });
    await dispatchAnnotationToLocalRunner({
      store,
      boardSlug: 'r10-board',
      annotationId: badTargetAnn.id,
      broadcast: () => {},
      env,
      homeDir,
    });
    expect(fsSync.existsSync(invokedMarker)).toBe(false);
    const badTargetAfter = (await store.listAnnotations('r10-board')).find((a) => a.id === badTargetAnn.id)!;
    expect(badTargetAfter.status).toBe('error');
    expect(badTargetAfter.error).toContain('could not be verified');

    // 5. Reconcile PID-reused & terminationPending running annotations on a fresh store instance (same PID!)
    const reusedAnn = await store.createAnnotation('r10-board', {
      kind: 'change_request',
      lens: 'brief',
      prompt: 'Same PID container restart annotation',
    });
    const reusedClaim = await store.claimAnnotationDispatch('r10-board', reusedAnn.id, {
      runnerHarness: 'codex',
    });
    store.recordLocalDispatchSpawningSync(reusedClaim.dispatchId, {
      boardSlug: 'r10-board',
      annotationId: reusedAnn.id,
      timeoutMs: 60_000,
    });
    const deadRunner = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      detached: true,
      stdio: 'ignore',
    });
    store.recordLocalDispatchRunnerSync(reusedClaim.dispatchId, deadRunner.pid!);
    await new Promise((r) => deadRunner.once('close', r));

    const freshStoreInstance = new ContextDeckStore({
      deckDir: path.join(dir, '.contextdeck'),
      projectRoot: dir,
      env,
      homeDir,
    });
    const reconciledSamePid = await freshStoreInstance.reconcileStaleAnnotationDispatches('Container restarted');
    expect(reconciledSamePid).toBeGreaterThanOrEqual(1);
    const reusedAfter = (await freshStoreInstance.listAnnotations('r10-board')).find((a) => a.id === reusedAnn.id)!;
    expect(reusedAfter.status).toBe('error');

    // 6. Real HTTP server shutdown with open SSE connection AND active cli-sync subprocess completes cleanly without hanging or leaking child
    const verifiedUuid = randomUUID();
    const realDir = await fs.realpath(dir);
    const codexSessionsDir = path.join(homeDir, '.codex', 'sessions', '2026', '11', '29');
    await fs.mkdir(codexSessionsDir, { recursive: true });
    await fs.writeFile(
      path.join(codexSessionsDir, `rollout-${verifiedUuid}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: verifiedUuid, cwd: realDir } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'R10 shutdown test thread' } })}\n`,
    );
    const syncSess = await freshStoreInstance.registerSession('r10-board', {
      title: 'CLI Sync Shutdown Target',
      harness: 'codex',
      externalRef: `codex:${verifiedUuid}`,
      lastSyncedRevision: 1,
    });
    const syncPidFile = path.join(dir, 'cli-sync-child.pid');
    const slowSyncCli = await writeFakeCli(
      binDir,
      'codex',
      `require('node:fs').writeFileSync(${JSON.stringify(syncPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    );
    await setupTrustedRunners(
      homeDir,
      {
        enabled: true,
        runners: {
          codex: {
            enabled: true,
            binary: slowSyncCli,
            allowSessionSync: true,
          },
        },
      },
      true,
    );
    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        const portNum = typeof addr === 'object' && addr ? addr.port : 14399;
        probe.close(() => resolve(portNum));
      });
    });
    const srv = await startServer({
      deckDir: path.join(dir, '.contextdeck'),
      projectRoot: dir,
      port: freePort,
      host: '127.0.0.1',
      env,
      homeDir,
    });
    const sseAbort = new AbortController();
    // Open an active SSE stream AND launch a long-running cli-sync request
    const ssePromise = fetch(`${srv.url}/api/events`, {
      headers: { Authorization: `Bearer ${srv.token}` },
      signal: sseAbort.signal,
    }).catch(() => null);
    const cliSyncPromise = fetch(`${srv.url}/api/boards/r10-board/sessions/${syncSess.id}/cli-sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.token}` },
    }).catch(() => null);

    for (let i = 0; i < 80; i += 1) {
      if (fsSync.existsSync(syncPidFile)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const syncChildPid = Number((await fs.readFile(syncPidFile, 'utf8')).trim());
    expect(isProcessGroupAlive(syncChildPid)).toBe(true);

    // srv.close() MUST NOT hang on the open SSE stream AND MUST kill & await the cli-sync child!
    await srv.close();
    sseAbort.abort();
    await Promise.allSettled([ssePromise, cliSyncPromise]);
    expect(isProcessGroupAlive(syncChildPid)).toBe(false);

    // 7. Concurrent hook installation throws ConflictError and preserves newer editor save
    const raceHookProj = await makeTempDir('cd-r10-hook-race-');
    const agentsFile = path.join(raceHookProj, 'AGENTS.md');
    await fs.writeFile(agentsFile, '# Initial Agents\n', 'utf8');
    await expect(
      installAutoSyncHooks(raceHookProj, 'r10-board', '.contextdeck/boards/r10-board/LIVE_CONTEXT.md', {
        onBeforeWrite: async (fp, attempt) => {
          // Simulate concurrent editor save replacing file before every write attempt
          const tmp = `${fp}.editor.${attempt}`;
          await fs.writeFile(tmp, `# Editor Save ${attempt}\nImportant concurrent edit!\n`, 'utf8');
          await fs.rename(tmp, fp);
        },
      }),
    ).rejects.toThrow(ConflictError);
    const preserved = await fs.readFile(agentsFile, 'utf8');
    expect(preserved).toContain('Editor Save 2');
    expect(preserved).not.toContain('contextdeck:live-context');
  });
});

it('serializes burst backfill generation across overlapping requests without weakening claim races', async () => {
  const project = await makeTempDir('backfill-lane-');
  const homeDir = await makeTempDir('backfill-lane-home-');
  const bin = await makeTempDir('backfill-lane-bin-');
  const lock = path.join(bin, 'active'); const log = path.join(bin, 'runs');
  const fake = await writeFakeCli(bin, 'codex', `
    const fs = require('node:fs');
    try { fs.writeFileSync(${JSON.stringify(lock)}, 'running', { flag: 'wx' }); }
    catch { fs.appendFileSync(${JSON.stringify(log)}, 'OVERLAP\\n'); process.exit(1); }
    fs.appendFileSync(${JSON.stringify(log)}, 'start\\n');
    setTimeout(() => { fs.unlinkSync(${JSON.stringify(lock)}); process.stdout.write('graph TD; New-->Policy;'); }, 80);
  `);
  const env = isolatedEnv(homeDir);
  await setupTrustedRunners(homeDir, { enabled: true, runners: { codex: { enabled: true, binary: fake, allowBackfill: true } } });
  const store = new ContextDeckStore(project); await store.createBoard({ slug: 'main', title: 'Lane' });
  await saveBoardBinding({ boardSlug: 'main', projectPath: project, deckDir: store.deckDir, env, homeDir });
  const a = await store.recordDecision('main', { title: 'Old policy' });
  for (let i = 0; i < 3; i++) await store.upsertDiagram('main', { title: `View ${i}`, content: 'graph TD; Old-->Policy;', basedOnDecisions: [a.id] });
  await store.recordDecision('main', { title: 'New policy', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  const tasks: Promise<unknown>[] = [];
  await Promise.all([1, 2].map(() => runSeamlessBackfill({ store, boardSlug: 'main', triggerReason: 'Burst fixture', broadcast: () => {}, env, homeDir, onTrackTask: task => tasks.push(task) })));
  await Promise.all(tasks);
  const runs = await fs.readFile(log, 'utf8'); expect(runs).not.toContain('OVERLAP'); expect(runs.match(/start/g)).toHaveLength(3);
  expect((await store.listJobs('main')).filter(job => job.status === 'done')).toHaveLength(3);
});
