import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { ContextDeckStore, saveBoardBinding, trustRunnerConfig } from '@contextdeck/core';
import { dispatchAnnotationToLocalRunner, resolveAutoRunner } from '../src/runner.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function fixture(externalRef?: string, verification: 'bound' | 'foreign' | undefined = undefined) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-explicit-target-'));
  dirs.push(root);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const env = { ...process.env, HOME: home, CONTEXTDECK_HOME: path.join(home, '.contextdeck'), CODEX_HOME: path.join(home, '.codex') };
  await fs.mkdir(env.CONTEXTDECK_HOME, { recursive: true });
  await fs.mkdir(project);
  const log = path.join(root, 'calls.jsonl');
  const binary = path.join(root, 'recording-fake');
  await fs.writeFile(binary, `#!${process.execPath}\nif (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.164.0'); process.exit(0); }\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n');process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('Fixture completed'));`, { mode: 0o700 });
  await fs.writeFile(path.join(env.CONTEXTDECK_HOME, 'runners.yaml'), JSON.stringify({ enabled: true, runners: {
    codex: { binary, allowChangeRequest: true, modes: { question: { model: 'fixture-model' }, change_request: { model: 'fixture-model' }, session_sync: { model: 'fixture-model' } } },
    'claude-code': { binary, allowChangeRequest: true, modes: { question: { model: 'fixture-model' }, change_request: { model: 'fixture-model' }, session_sync: { model: 'fixture-model' } } },
  } }));
  await trustRunnerConfig({ env, homeDir: home });
  const store = new ContextDeckStore({ deckDir: path.join(project, '.contextdeck'), projectRoot: project, env, homeDir: home });
  await store.createBoard({ slug: 'main', title: 'Fixture' });
  await saveBoardBinding({ boardSlug: 'main', projectPath: project, deckDir: store.deckDir, env, homeDir: home });
  const session = await store.registerSession('main', { title: 'Target', harness: 'codex', externalRef });
  if (verification) {
    const id = externalRef!.slice('codex:'.length);
    const sessions = path.join(env.CODEX_HOME, 'sessions');
    await fs.mkdir(sessions, { recursive: true });
    await fs.writeFile(path.join(sessions, `rollout-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, cwd: verification === 'bound' ? project : home } }) + '\n');
  }
  return {
    store, session, env, home, log,
    async dispatch(explicit: boolean, runnerHarness = 'codex') {
      const ann = await store.createAnnotation('main', { kind: 'change_request', prompt: 'Fixture only', runnerHarness, ...(explicit ? { targetSessionId: session.id } : {}) });
      await dispatchAnnotationToLocalRunner({ store, boardSlug: 'main', annotationId: ann.id, env, homeDir: home, broadcast: () => {} });
      return (await store.listAnnotations('main')).find(a => a.id === ann.id)!;
    },
  };
}

for (const runner of ['codex', 'auto']) {
  it.each(['missing', 'malformed', 'unverified', 'foreign'] as const)(`IR-01: ${runner} rejects explicit %s reference without spawning`, async (kind) => {
    const ref = kind === 'missing' ? undefined : kind === 'malformed' ? 'codex:not-a-native-id' : `codex:${randomUUID()}`;
    const f = await fixture(ref, kind === 'foreign' ? 'foreign' : undefined);
    const result = await f.dispatch(true, runner);
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/target session/i);
    expect(result.error).toMatch(/native|verified/i);
    await expect(fs.access(f.log)).rejects.toThrow();
  });
}

it.each(['codex', 'auto'])('IR-01: %s resumes the correctly verified explicit native reference', async (runner) => {
  const id = randomUUID();
  const f = await fixture(`codex:${id}`, 'bound');
  expect((await f.dispatch(true, runner)).status).toBe('resolved');
  const args = JSON.parse((await fs.readFile(f.log, 'utf8')).trim());
  expect(args).toContain('resume');
  expect(args).toContain(id);
});

it('IR-01: preserves new-thread fallback without an explicit target', async () => {
  const f = await fixture();
  expect((await f.dispatch(false)).status).toBe('resolved');
  expect(JSON.parse((await fs.readFile(f.log, 'utf8')).trim())).not.toContain('resume');
});

it('IR-01: explicit requested provider still must match the target harness', async () => {
  const f = await fixture(`codex:${randomUUID()}`, 'bound');
  const result = await f.dispatch(true, 'claude-code');
  expect(result.status).toBe('error');
  expect(result.error).toMatch(/disagrees with requested runner/);
  await expect(fs.access(f.log)).rejects.toThrow();
  await expect(f.store.registerSession('main', { title: 'Mismatch', harness: 'codex', externalRef: `claude-code:${randomUUID()}` })).rejects.toThrow(/conflicts with externalRef/);
  // Imported snapshots must not turn a mismatched reference into a fresh thread either.
  const snapshot = await f.store.getSnapshot('main');
  snapshot.sessions[0].externalRef = `claude-code:${randomUUID()}`;
  const resolved = await resolveAutoRunner(snapshot, { targetSessionId: f.session.id, mode: 'change_request', env: f.env, homeDir: f.home });
  expect(resolved.runner).toBeNull();
});
