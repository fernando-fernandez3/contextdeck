import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { V2Store, renderLiveContextMarkdown } from '../src/store.js';
import { scanRepository, readRepoFileSnippet } from '../src/scanner.js';
import { synthesizeBoard } from '../src/synthesizer.js';
import { startV2Server } from '../src/server.js';
import { runV2Hook } from '../src/hooks.js';
import { parsePackUpdate } from '../src/pack.js';
import { savePreservedDaemonEnv, loadDaemonEnv } from '../src/env.js';

async function makeTempGitRepo(name: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `cdeck2-${name}-`)));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'src', 'engine.ts'),
    'export function runPipeline(input: string) { return input.trim(); }\nexport class StateStore {}\n',
  );
  await fs.writeFile(path.join(dir, 'README.md'), '# Demo Engine\nClean test repo.\n');
  execFileSync('git', ['-C', dir, 'init', '-b', 'main']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User']);
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'Initial engine architecture']);
  return dir;
}

describe('ContextDeck v2 Core, Auto-Synthesis, Server & Hooks', () => {
  it('scans a real git repo, synthesizes zero-footprint without editing the repo, and protects file reads', async () => {
    const repo = await makeTempGitRepo('scan');
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck2-home-')));
    try {
      const scan = await scanRepository(repo);
      expect(scan.branch).toBe('main');
      expect(scan.metrics.fileCount).toBe(2);
      expect(scan.keyFiles[0]?.exports).toContain('runPipeline');

      // Verify path traversal is blocked on readRepoFileSnippet
      expect(await readRepoFileSnippet(repo, '../../etc/passwd')).toBeNull();
      const snippet = await readRepoFileSnippet(repo, 'src/engine.ts');
      expect(snippet?.content).toContain('runPipeline');

      const store = new V2Store(home);
      const dossier = await synthesizeBoard(store, repo, { slug: 'demo-engine', backend: 'static' });
      expect(dossier.slug).toBe('demo-engine');
      expect(dossier.revision).toBe(1);
      expect(dossier.architecture.nodes.length).toBeGreaterThan(0);

      // Zero footprint: repo working tree must remain 100% clean
      const status = execFileSync('git', ['-C', repo, 'status', '--short'], { encoding: 'utf8' });
      expect(status.trim()).toBe('');

      // Subdirectory resolves back to attached board automatically
      expect(await store.findSlugForPath(path.join(repo, 'src'))).toBe('demo-engine');

      // LIVE_CONTEXT.md is written and compact
      const liveMd = await fs.readFile(store.liveContextPath('demo-engine'), 'utf8');
      expect(liveMd).toContain('ContextDeck Live Briefing');
      expect(renderLiveContextMarkdown(dossier)).toBe(liveMd);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('records decisions, resolves open questions, checkpoints cross-harness sessions, and serves REST API', async () => {
    const repo = await makeTempGitRepo('api');
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck2-api-home-')));
    const store = new V2Store(home);
    await synthesizeBoard(store, repo, { slug: 'api-board', backend: 'static' });

    const srv = await startV2Server({ store, port: 0, watch: false });
    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // Record an open question, then resolve it into a decision
      const qRes = await fetch(`${base}/api/boards/api-board/questions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Use SSE or WebSockets for live sync?' }),
      });
      expect(qRes.status).toBe(200);
      const qData = (await qRes.json()) as { dossier: { state: { openQuestions: Array<{ id: string }> } } };
      const qId = qData.dossier.state.openQuestions[0]!.id;

      const dRes = await fetch(`${base}/api/boards/api-board/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Use SSE for live sync',
          choice: 'Native HTTP SSE',
          rationale: 'Zero extra deps and instant reconnect',
          resolvesQuestionId: qId,
        }),
      });
      expect(dRes.status).toBe(200);
      const dData = (await dRes.json()) as {
        dossier: { state: { openQuestions: unknown[]; decisions: Array<{ title: string }> } };
      };
      expect(dData.dossier.state.openQuestions).toHaveLength(0);
      expect(dData.dossier.state.decisions[0]?.title).toBe('Use SSE for live sync');

      // Answer a mastery check and verify persistence
      const boardRes = await fetch(`${base}/api/boards/api-board`);
      const boardData = (await boardRes.json()) as {
        dossier: { learning: { masteryChecks: Array<{ id: string; correctIndex: number }> } };
      };
      const firstCheck = boardData.dossier.learning.masteryChecks[0]!;
      const mRes = await fetch(`${base}/api/boards/api-board/mastery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checkId: firstCheck.id, selectedIndex: firstCheck.correctIndex }),
      });
      expect(mRes.status).toBe(200);
      const mData = (await mRes.json()) as {
        dossier: { learning: { masteryProgress: Record<string, { status: string }> } };
      };
      expect(mData.dossier.learning.masteryProgress[firstCheck.id]?.status).toBe('nailed');

      // Cross-harness session checkpoint
      const updated = await store.checkpointSession('api-board', {
        harness: 'codex',
        label: 'Codex review pass',
        summary: 'Verified atomic writes and zero-footprint hooks.',
        filesTouched: ['src/engine.ts'],
      });
      expect(updated.sessions[0]?.harness).toBe('codex');
    } finally {
      await srv.close();
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('delivers read-only hook context only in attached checkouts and runs optional MCP silently in unbound repos', async () => {
    const repo = await makeTempGitRepo('hook');
    const unbound = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck2-unbound-')));
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck2-hook-home-')));
    try {
      const store = new V2Store(home);
      await synthesizeBoard(store, repo, { slug: 'hook-board', backend: 'static' });

      // Capture stdout for unbound vs attached hook
      let captured = '';
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stdout.write;

      try {
        await runV2Hook(store, 'claude-code', 'SessionStart', unbound);
        expect(captured).toBe('');

        await runV2Hook(store, 'claude-code', 'SessionStart', repo);
        const parsed = JSON.parse(captured);
        expect(parsed.hookSpecificOutput.additionalContext).toContain('ContextDeck Live Briefing');
      } finally {
        process.stdout.write = origWrite;
      }

      // Optional standby MCP in unbound checkout
      const cliPath = path.resolve(import.meta.dirname, '../dist/cli.js');
      const child = spawn(process.execPath, [cliPath, 'mcp', '--optional', '--home', home], {
        cwd: unbound,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const lines: Array<Record<string, unknown>> = [];
      let buf = '';
      child.stdout.on('data', (c) => {
        buf += String(c);
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            try {
              lines.push(JSON.parse(line));
            } catch {
              // ignore
            }
          }
        }
      });

      const waitMsg = async (id: number) => {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const hit = lines.find((m) => m.id === id);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for MCP id=${id}`);
      };

      try {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
          }) + '\n',
        );
        expect((await waitMsg(1)).result).toBeDefined();
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board_list', arguments: {} } }) +
            '\n',
        );
        const resp = await waitMsg(2);
        const text = (resp.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? '';
        expect(JSON.parse(text).connected).toBe(false);
        expect(await fs.readdir(unbound)).toEqual([]);
      } finally {
        child.stdin.end();
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(unbound, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('supports concurrent locked mutations, pack apply (fenced JSON), in-repo storage, annotations, and CSRF guard', async () => {
    const repo = await makeTempGitRepo('pro');
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck2-pro-home-')));
    const store = new V2Store(home);
    try {
      // 1) Dual storage mode: --in-repo mirrors dossier.json + LIVE_CONTEXT.md into <repo>/.contextdeck/
      const init = await synthesizeBoard(store, repo, {
        slug: 'team-repo',
        backend: 'static',
        storageMode: 'in-repo',
      });
      expect(init.storageMode).toBe('in-repo');
      const repoDossier = await fs.readFile(path.join(repo, '.contextdeck', 'dossier.json'), 'utf8');
      expect(JSON.parse(repoDossier).slug).toBe('team-repo');

      // 2) Concurrent file-locked mutations (10 parallel decision writes must lose ZERO writes)
      await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          store.recordDecision('team-repo', {
            title: `Concurrent Decision ${idx}`,
            choice: `Choice ${idx}`,
            rationale: 'Testing multi-process file lock integrity',
          }),
        ),
      );
      const afterConcurrent = await store.getDossier('team-repo');
      const concurrentTitles = (afterConcurrent?.state.decisions ?? []).map((d) => d.title);
      for (let i = 0; i < 10; i++) {
        expect(concurrentTitles).toContain(`Concurrent Decision ${i}`);
      }

      // 3) Context Pack fenced-JSON Markdown update (`pack apply`)
      const fenced = [
        'Here is the bot summary:',
        '```json',
        JSON.stringify({
          executiveSummary: 'Updated cleanly from automated bot sync.',
          decisions: [{ title: 'Bot Synced Decision', choice: 'Use pack apply', rationale: 'Repeatable JSON' }],
        }),
        '```',
      ].join('\n');
      const afterPack = await store.applyPackUpdate('team-repo', parsePackUpdate(fenced));
      expect(afterPack.state.executiveSummary).toBe('Updated cleanly from automated bot sync.');
      expect(afterPack.state.decisions[0]?.title).toBe('Bot Synced Decision');

      // 4) 2-way inline annotations & loopback Origin CSRF protection
      const srv = await startV2Server({ store, port: 0, watch: false });
      try {
        const base = `http://127.0.0.1:${srv.port}`;

        // Cross-origin POST must be rejected with 403
        const csrfRes = await fetch(`${base}/api/boards/team-repo/annotations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
          body: JSON.stringify({ kind: 'note', selectedText: 'bad', comment: 'csrf' }),
        });
        expect(csrfRes.status).toBe(403);

        // Same-origin / loopback annotation + resolve works
        const annRes = await fetch(`${base}/api/boards/team-repo/annotations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base },
          body: JSON.stringify({
            kind: 'note',
            page: 'state',
            targetLabel: 'State & Direction',
            selectedText: 'Updated cleanly',
            comment: 'Looks solid for release',
            autoAnswer: false,
          }),
        });
        expect(annRes.status).toBe(200);
        const annData = (await annRes.json()) as { annotation: { id: string }; dossier: { annotations: Array<{ id: string }> } };
        expect(annData.dossier.annotations).toHaveLength(1);

        const resResolve = await fetch(`${base}/api/boards/team-repo/annotations/${annData.annotation.id}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base },
          body: JSON.stringify({}),
        });
        expect(resResolve.status).toBe(200);
        const resolvedData = (await resResolve.json()) as { dossier: { annotations: Array<{ status: string }> } };
        expect(resolvedData.dossier.annotations[0]?.status).toBe('resolved');
      } finally {
        await srv.close();
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('scopes monorepos by path, prioritizes branch diffs, spans extraRepos, preserves boards on CLI failure, loads daemon.env, and enforces strict additive pack apply', async () => {
    const mono = await makeTempGitRepo('mono');
    const companion = await makeTempGitRepo('deploy');
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck2-mono-home-')));
    try {
      // Create alphabetically earlier noise + target service folder + companion repo config
      await fs.mkdir(path.join(mono, 'aaa-noise'), { recursive: true });
      await fs.writeFile(path.join(mono, 'aaa-noise', 'junk.ts'), 'export const noise = 1;\n');
      await fs.mkdir(path.join(mono, 'zzz-service'), { recursive: true });
      await fs.writeFile(path.join(mono, 'zzz-service', 'handler.ts'), 'export function handleOrder() { return true; }\n');
      execFileSync('git', ['-C', mono, 'add', '.']);
      execFileSync('git', ['-C', mono, 'commit', '-m', 'chore: bump patch version to 0.2.739']);

      // Feature branch changing a file outside alphabetical order
      execFileSync('git', ['-C', mono, 'checkout', '-b', 'feat/branch-focus']);
      await fs.writeFile(path.join(mono, 'zzz-service', 'feature.ts'), 'export const branchFocus = true;\n');
      execFileSync('git', ['-C', mono, 'add', '.']);
      execFileSync('git', ['-C', mono, 'commit', '-m', 'Add feature handler']);

      await fs.mkdir(path.join(companion, 'envs'), { recursive: true });
      await fs.writeFile(path.join(companion, 'envs', 'prod.yaml'), 'replicas: 3\n');
      execFileSync('git', ['-C', companion, 'add', '.']);
      execFileSync('git', ['-C', companion, 'commit', '-m', 'Add prod config']);

      // 1) Scoped multi-repo scan ignores aaa-noise and includes zzz-service + companion/envs
      const scan = await scanRepository(mono, {
        scopePaths: ['zzz-service'],
        extraRepos: [{ path: companion, scopePaths: ['envs'] }],
        baseBranch: 'main',
      });
      const paths = scan.keyFiles.map((f) => f.relPath);
      expect(paths.some((p) => p.includes('aaa-noise'))).toBe(false);
      expect(paths).toContain('zzz-service/feature.ts');
      expect(scan.branchChangedFiles).toContain('zzz-service/feature.ts');
      // Companion file readable via readRepoFileSnippet
      const companionName = path.basename(companion);
      const compSnippet = await readRepoFileSnippet(mono, `${companionName}/envs/prod.yaml`, 20, [
        { path: companion, scopePaths: ['envs'] },
      ]);
      expect(compSnippet?.content).toContain('replicas: 3');

      // 2) Non-destructive synthesis failure: NEVER wipe a rich existing board!
      const store = new V2Store(home);
      const initial = await synthesizeBoard(store, mono, {
        slug: 'my-service',
        backend: 'static',
        scopePaths: ['zzz-service'],
        extraRepos: [{ path: companion, scopePaths: ['envs'] }],
      });
      // Deterministic init must NOT turn `chore: bump patch version` into a decision
      expect(initial.state.decisions).toHaveLength(0);

      // Simulate a rich LLM-synthesized board with an unpinned decision
      const rich = await store.saveDossier({
        ...initial,
        synthesizer: 'claude',
        state: {
          ...initial.state,
          northStar: 'Keep critical service reliable across monorepo and deploy configs.',
          decisions: [
            {
              id: 'dec_rich_1',
              title: 'Use typed RPC boundaries',
              status: 'accepted',
              choice: 'Typed protobuf contracts',
              rationale: 'Prevents schema drift',
              tradeoff: 'Requires codegen step',
              linkedNodeIds: [],
              source: 'claude-code',
              recordedAt: '2026-12-03',
            },
          ],
          now: [{ id: 'now_existing', title: 'Existing active work', detail: 'Keep me', files: [] }],
        },
      });

      // Trigger a failing synthesis (point PATH to a bogus claude script that exits 1 "Not logged in")
      const fakeBin = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck2-fakebin-')));
      const fakeClaude = path.join(fakeBin, 'claude');
      await fs.writeFile(fakeClaude, '#!/bin/sh\necho "Not logged in" >&2\nexit 1\n', { mode: 0o755 });
      const prevPath = process.env.PATH;
      process.env.PATH = `${fakeBin}:/usr/bin:/bin`;
      try {
        const afterFailure = await synthesizeBoard(store, mono, { slug: 'my-service', backend: 'claude' });
        expect(afterFailure.state.northStar).toBe(rich.state.northStar);
        expect(afterFailure.state.decisions.map((d) => d.title)).toContain('Use typed RPC boundaries');
        expect(afterFailure.lastSyncError).toContain('Not logged in');
        expect(afterFailure.lastSyncError).toContain('Existing board content was preserved');
      } finally {
        process.env.PATH = prevPath;
        await fs.rm(fakeBin, { recursive: true, force: true });
      }

      // 3) daemon.env preserves and reloads explicit auth/endpoint vars
      const savedEnv = await savePreservedDaemonEnv(
        ['TEST_CORP_ENDPOINT', 'TEST_CORP_TOKEN'],
        { TEST_CORP_ENDPOINT: 'https://llm.internal', TEST_CORP_TOKEN: 'tok_123' },
        home,
      );
      expect(savedEnv.writtenKeys).toEqual(['TEST_CORP_ENDPOINT', 'TEST_CORP_TOKEN']);
      expect(loadDaemonEnv(home)).toEqual({
        TEST_CORP_ENDPOINT: 'https://llm.internal',
        TEST_CORP_TOKEN: 'tok_123',
      });

      // 4) Strict pack apply rejects unknown fields and merges now/next/blocked additively by default
      expect(() =>
        parsePackUpdate(JSON.stringify({ summary: 'bot', unknownMysteryField: 'oops' })),
      ).toThrow(/Unrecognized key/i);

      const merged = await store.applyPackUpdate(
        'my-service',
        parsePackUpdate(JSON.stringify({ now: [{ title: 'Bot Added Item', detail: 'From bot' }] })),
      );
      const nowTitles = merged.state.now.map((w) => w.title);
      expect(nowTitles).toContain('Existing active work');
      expect(nowTitles).toContain('Bot Added Item');

      const retired = await store.applyPackUpdate(
        'my-service',
        parsePackUpdate(JSON.stringify({ removeNowIds: ['now_existing'] })),
      );
      expect(retired.state.now.map((w) => w.title)).toEqual(['Bot Added Item']);
    } finally {
      await fs.rm(mono, { recursive: true, force: true });
      await fs.rm(companion, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
