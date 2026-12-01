import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextDeckStore, saveLocalProject, removeLocalProject } from '@contextdeck/core';
import { setupScopedGrokMcp, removeScopedGrokMcp, scopedMcpStore } from '../dist/scoped-mcp.js';
const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'grok-mcp-'))); roots.push(root);
  const profile = path.join(root, '.grok'), deck = path.join(root, 'deck');
  for (const dir of [profile, deck]) await fs.mkdir(dir, { mode: 0o700 });
  vi.stubEnv('HOME', root); vi.stubEnv('GROK_HOME', ''); vi.stubEnv('CONTEXTDECK_HOME', path.join(root, 'home'));
  const store = new ContextDeckStore({ deckDir: deck });
  const enroll = async (board: string) => {
    const project = path.join(root, board); await fs.mkdir(project, { mode: 0o700 });
    await store.createBoard({ slug: board, title: board });
    await saveLocalProject({ projectRoot: project, deckDir: deck, board, zeroFootprint: true, profiles: [{ harness: 'grok-build', id: 'local', transcriptRoot: profile, lifecycle: { contract: 'grok-build-hooks-v1' } }] });
    return project;
  };
  return { root, profile, store, enroll, config: path.join(profile, 'config.toml') };
}
it('keeps two explicit named projects separate, ignores host cwd/env, and removes stale enrollment safely', async () => {
  const f = await fixture(), one = await f.enroll('one'), two = await f.enroll('two');
  const foreign = '# preserve comments\r\n[unrelated]\r\nvalue = "preserve"\r\n';
  await fs.writeFile(f.config, foreign);
  const first = await setupScopedGrokMcp(one, 'local'), second = await setupScopedGrokMcp(two, 'local');
  expect(first.name).not.toBe(second.name);
  const raw = await fs.readFile(f.config, 'utf8'); expect(raw.startsWith(foreign)).toBe(true);
  await setupScopedGrokMcp(one, 'local'); expect(await fs.readFile(f.config, 'utf8')).toBe(raw);
  vi.stubEnv('CONTEXTDECK_BOARD', 'two');
  const store = await scopedMcpStore(first.registration);
  await store.runRequest('decision_record', {}, () => store.recordDecision(undefined, { title: 'One only' }));
  expect(await f.store.listDecisions('two')).toEqual([]);
  await removeLocalProject(one);
  await expect(store.runRequest('read', {}, () => store.getSnapshot('one'))).rejects.toThrow('unavailable');
  await removeScopedGrokMcp(first.name);
  expect(await fs.readFile(f.config, 'utf8')).toContain(second.name);
  await removeScopedGrokMcp(second.name); expect(await fs.readFile(f.config, 'utf8')).toBe(foreign);
  expect(await fs.readdir(one)).toEqual([]); expect(await fs.readdir(two)).toEqual([]);
});
it('preserves edited registrations and rejects unowned collisions, symlinks and malformed TOML', async () => {
  const f = await fixture(), project = await f.enroll('main');
  const installed = await setupScopedGrokMcp(project, 'local');
  const raw = await fs.readFile(f.config, 'utf8'), edited = raw.replace('command = ', 'env = { EXTRA = "edited" }\ncommand = ');
  await fs.writeFile(f.config, edited);
  await expect(removeScopedGrokMcp(installed.name)).rejects.toThrow('edited');
  expect(await fs.readFile(f.config, 'utf8')).toBe(edited);
  await fs.writeFile(f.config, raw); await removeScopedGrokMcp(installed.name);
  const collision = `[mcp_servers.${installed.name}]\ncommand = "unowned"\n`;
  await fs.writeFile(f.config, collision);
  await expect(setupScopedGrokMcp(project, 'local')).rejects.toThrow('unowned');
  expect(await fs.readFile(f.config, 'utf8')).toBe(collision);
  await fs.writeFile(f.config, '[broken'); await expect(setupScopedGrokMcp(project, 'local')).rejects.toThrow();
  await fs.rename(f.config, f.config + '.saved'); await fs.symlink(f.config + '.saved', f.config);
  await expect(setupScopedGrokMcp(project, 'local')).rejects.toThrow('Unsafe');
});
it('rejects ownership markers inside TOML strings without modifying the user file', async () => {
  const f = await fixture(), project = await f.enroll('main');
  const installed = await setupScopedGrokMcp(project, 'local'), block = await fs.readFile(f.config, 'utf8');
  const raw = `notes = '''\n${block}'''\n`; await fs.writeFile(f.config, raw);
  await expect(removeScopedGrokMcp(installed.name)).rejects.toThrow('table');
  expect(await fs.readFile(f.config, 'utf8')).toBe(raw);
});
it('restores user TOML without a final newline byte for byte', async () => {
  const f = await fixture(), project = await f.enroll('main'), second = await f.enroll('second');
  const original = 'title = "preserve without newline"'; await fs.writeFile(f.config, original);
  const installed = await setupScopedGrokMcp(project, 'local');
  const other = await setupScopedGrokMcp(second, 'local');
  await setupScopedGrokMcp(project, 'local');
  await removeScopedGrokMcp(installed.name);
  await removeScopedGrokMcp(other.name);
  expect(await fs.readFile(f.config, 'utf8')).toBe(original);
});
