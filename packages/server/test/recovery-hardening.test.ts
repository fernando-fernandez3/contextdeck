import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextDeckStore, SecurityError, executeSupervisedCommand, isProcessGroupAlive, saveBoardBinding } from '@contextdeck/core';
import { buildRunnerArgs } from '../src/runner.js';
import { discoverAllLocalSessions, verifyLocalSessionBelongsToProject } from '../src/session-discovery.js';
import { installAutoSyncHooks } from '../src/backfill.js';

const dirs: string[] = [];
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cd-recovery-regression-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

it('rejects Antigravity for every read-only mode even with the legacy opt-in', () => {
  for (const mode of ['question', 'backfill', 'session_sync'] as const) {
    expect(() => buildRunnerArgs({
      harness: 'antigravity', cli: 'agy', binaryPath: '/unused/fake', label: 'fake',
      allowQuestion: true, allowBackfill: true, allowSessionSync: true,
      allowChangeRequest: true, allowDangerousPermissions: true, allowReadOnlyInPlanMode: true,
    }, mode)).toThrow(SecurityError);
  }
});

it('remembers completed attempt keys across intervening reruns, even with force', async () => {
  const store = new ContextDeckStore(await fixture());
  await store.createBoard({ slug: 'main', title: 'Attempts' });
  const ann = await store.createAnnotation('main', { kind: 'change_request', prompt: 'fixture work' });
  for (const attemptKey of ['first', 'second']) {
    const claim = await store.claimAnnotationDispatch('main', ann.id, { attemptKey });
    expect(claim.claimed).toBe(true);
    await store.completeAnnotationDispatch('main', ann.id, { dispatchId: claim.dispatchId, status: 'resolved' });
  }
  const reopened = new ContextDeckStore(store.projectRoot!);
  expect((await reopened.claimAnnotationDispatch('main', ann.id, { attemptKey: 'first', force: true })).claimed).toBe(false);
});

it('never replaces an existing hook block with a whole-file write', async () => {
  const dir = await fixture();
  const file = path.join(dir, 'AGENTS.md');
  await fs.writeFile(file, '# User instructions\n');
  await installAutoSyncHooks(dir, 'main', '.contextdeck/old.md');
  const original = await fs.readFile(file, 'utf8');
  // Updating an existing block cannot CAS an uncoordinated editor's rename. Surface a conflict.
  await expect(installAutoSyncHooks(dir, 'main', '.contextdeck/new.md')).rejects.toThrow(/conflict|manual|existing/i);
  expect(await fs.readFile(file, 'utf8')).toBe(original);
});

it('bounds directory enumeration even when every entry is irrelevant', async () => {
  const root = await fixture();
  let reads = 0;
  const open = vi.spyOn(fs, 'opendir').mockImplementation(async () => ({
    read: async () => { reads += 1; return { name: `noise-${reads}`, isFile: () => false, isDirectory: () => false }; },
    close: async () => {},
  }) as unknown as Awaited<ReturnType<typeof fs.opendir>>);
  try {
    await discoverAllLocalSessions({ projectRoot: root, roots: {
      codexDir: root, claudeDir: path.join(root, 'absent-claude'), antigravityDir: path.join(root, 'absent-agy'),
    } });
    expect(reads).toBe(6_000);
  } finally { open.mockRestore(); }
});

it('does not settle after SIGKILL until group termination is confirmed', async () => {
  const root = await fixture();
  let pid = 0;
  let reportAlive = true;
  let settled = false;
  const kill = process.kill.bind(process);
  const probe = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (pid && target === -pid && signal === 0 && reportAlive) return true;
    return kill(target, signal);
  });
  const run = executeSupervisedCommand({
    argv: [process.execPath, '-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
    cwd: root, timeoutMs: 200, onSpawn: (childPid) => { pid = childPid; },
  }).then((result) => { settled = true; return result; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 2700));
    expect(settled).toBe(false);
  } finally {
    reportAlive = false;
    probe.mockRestore();
  }
  const result = await run;
  expect(result.terminated).toBe(true);
  expect(result.ok).toBe(false);
  expect(isProcessGroupAlive(pid)).toBe(false);
});

it('awaits helpers even when the parent exits successfully and closes its pipes', async () => {
  const root = await fixture();
  const result = await executeSupervisedCommand({
    argv: [process.execPath, '-e', `
      require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).unref();
    `], cwd: root, timeoutMs: 2000,
  });
  expect(result.terminated).toBe(true);
  expect(result.ok).toBe(false);
});

it('requires a fresh key for reruns after failures as well as successful completion', async () => {
  const store = new ContextDeckStore(await fixture());
  await store.createBoard({ slug: 'main', title: 'Retries' });
  const annotation = await store.createAnnotation('main', { kind: 'change_request', prompt: 'fixture work' });
  const claim = await store.claimAnnotationDispatch('main', annotation.id, { attemptKey: 'original' });
  await store.completeAnnotationDispatch('main', annotation.id, { dispatchId: claim.dispatchId, status: 'error' });
  expect((await store.claimAnnotationDispatch('main', annotation.id)).claimed).toBe(false);
  expect((await store.claimAnnotationDispatch('main', annotation.id, { attemptKey: 'rerun' })).claimed).toBe(true);
});

it('rejects nested independent workspace pointers for disclosure and resume', async () => {
  const project = await fixture();
  const nested = path.join(project, 'independent');
  const profile = await fixture();
  const sessions = path.join(profile, '.codex', 'sessions');
  await fs.mkdir(nested);
  await fs.writeFile(path.join(nested, '.contextdeck.yaml'), 'workspace: separate\n');
  await fs.mkdir(sessions, { recursive: true });
  const id = randomUUID();
  await fs.writeFile(path.join(sessions, `rollout-${id}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: nested } }) + '\n' +
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Private independent project context' } }) + '\n');
  expect(await discoverAllLocalSessions({ projectRoot: project, homeDir: profile })).toEqual([]);
  expect(await verifyLocalSessionBelongsToProject({ harness: 'codex', nativeId: id, projectRoot: project, homeDir: profile })).toBe(false);
});

it('keeps mirrors from separate workspaces distinct and ignored in the bound project', async () => {
  const project = await fixture();
  const home = await fixture();
  const env = { HOME: home, CONTEXTDECK_HOME: path.join(home, '.contextdeck') };
  await fs.mkdir(path.join(project, '.contextdeck'));
  execFileSync('/usr/bin/git', ['init', '-q', project]);
  const names: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const store = new ContextDeckStore(await fixture());
    store.setRuntimeContext({ env, homeDir: home });
    await store.createBoard({ slug: 'main', title: `Workspace ${i}`, projectPath: project });
    await saveBoardBinding({ boardSlug: 'main', projectPath: project, deckDir: store.deckDir, env, homeDir: home });
    await store.writeLiveContextMirror('main', { env, homeDir: home, strictExternal: true });
    const name = path.join('.contextdeck', await store.getExternalMirrorFilename('main'));
    names.push(name);
    expect(await fs.readFile(path.join(project, name), 'utf8')).toContain(`Workspace ${i}`);
    expect(execFileSync('/usr/bin/git', ['check-ignore', name], { cwd: project, encoding: 'utf8' }).trim()).toBe(name);
  }
  expect(names[0]).not.toBe(names[1]);
});
