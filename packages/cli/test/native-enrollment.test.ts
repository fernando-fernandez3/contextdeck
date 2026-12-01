import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('@contextdeck/core', async original => ({ ...await original<any>(), verifyNativeExecutable: async () => {}, preflightNative: async () => { throw new Error('preflight reached'); } }));
import { findLocalProject, saveLocalProject } from '@contextdeck/core';
import { fileURLToPath } from 'node:url';
import { enrollNativeCodex, launchNativeCodex } from '../src/native-codex.js';
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function setup() {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-enrollment-')); roots.push(root);
 const project = path.join(root, 'project'), profile = path.join(root, 'profile'), home = path.join(root, 'authority'), deck = path.join(root, 'deck');
 for (const p of [project, profile, home, deck, path.join(project, '.git')]) await fs.mkdir(p, { mode: 0o700 });
 vi.stubEnv('HOME', root); vi.stubEnv('CONTEXTDECK_HOME', home);
 await saveLocalProject({ projectRoot: project, deckDir: deck, board: 'main', zeroFootprint: true, profiles: [] });
 const auth = path.join(profile, 'auth.json'); await fs.writeFile(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { synthetic: 'stand-in' } }), { mode: 0o600 });
 return { root, project, profile, auth };
}
it('preserves the exact generated observers and enrollment identity on re-enrollment', async () => {
 const f = await setup();
 await enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high');
 const before = findLocalProject(f.project)!; const hooks = await fs.readFile(path.join(f.profile, 'hooks.json'), 'utf8');
 await enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high');
 expect(await fs.readFile(path.join(f.profile, 'hooks.json'), 'utf8')).toBe(hooks);
 expect(findLocalProject(f.project)!.profiles[0].native!.enrollmentId).toBe(before.profiles[0].native!.enrollmentId);
});
it('allows native-persisted trust and presentation state on re-enrollment and launch', async () => {
 const f = await setup(); await enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high');
 await fs.writeFile(path.join(f.profile, 'config.toml'), `[projects.${JSON.stringify(f.project)}]\ntrust_level = "trusted"\n[tui]\nanimations = false\n[hooks.state.observer]\ntrusted_hash = "sha256:${'a'.repeat(64)}"\nenabled = true\n`, { mode: 0o600 });
 await expect(enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high')).resolves.toBeUndefined();
 const input = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'), output = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
 Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true }); Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
 try { await expect(launchNativeCodex(f.project, 'test')).rejects.toThrow('preflight reached'); }
 finally { if (input) Object.defineProperty(process.stdin, 'isTTY', input); else delete (process.stdin as any).isTTY; if (output) Object.defineProperty(process.stdout, 'isTTY', output); else delete (process.stdout as any).isTTY; }
});
it.each(['extra-event', 'extra-command', 'extra-field', 'changed-command', 'config'])('rejects %s on re-enrollment without changing the binding', async kind => {
 const f = await setup(); await enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high');
 const file = path.join(f.profile, 'hooks.json'); const hooks = JSON.parse(await fs.readFile(file, 'utf8'));
 // Configuration fixtures only. No command is ever executed.
 if (kind === 'extra-event') hooks.hooks.SessionStart = [];
 if (kind === 'extra-command') hooks.hooks.Stop[0].hooks.push({ type: 'command', command: 'fixture-only' });
 if (kind === 'extra-field') hooks.hooks.Stop[0].matcher = '*';
 if (kind === 'changed-command') hooks.hooks.Stop[0].hooks[0].command = 'fixture-only';
 if (kind === 'config') await fs.writeFile(path.join(f.profile, 'config.toml'), 'model = "fixture-other"\n');
 else await fs.writeFile(file, JSON.stringify(hooks));
 const before = findLocalProject(f.project);
 await expect(enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high')).rejects.toThrow(/observer|configuration/i);
 expect(findLocalProject(f.project)).toEqual(before);
});
it.each(['observer', 'dependency'])('rejects an installed %s inside another mapped writable project', async kind => {
 const f = await setup();
 const projectRoot = await fs.realpath(kind === 'observer' ? fileURLToPath(new URL('..', import.meta.url)) : fileURLToPath(new URL('../../core', import.meta.url)));
 await fs.mkdir(path.join(f.root, 'other-deck'), { mode: 0o700 });
 await saveLocalProject({ projectRoot, deckDir: path.join(f.root, 'other-deck'), board: 'main', zeroFootprint: true, profiles: [] });
 await expect(enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high')).rejects.toThrow(/observer|overlaps/i);
 expect(findLocalProject(f.project)!.profiles).toHaveLength(0);
});
it.each(['hook-change', 'new-mapping'])('revalidates %s at launch before native preflight', async kind => {
 const f = await setup(); await enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high');
 if (kind === 'hook-change') {
  const file = path.join(f.profile, 'hooks.json'); const hooks = JSON.parse(await fs.readFile(file, 'utf8')); hooks.extra = true;
  await fs.writeFile(file, JSON.stringify(hooks));
 } else {
  const projectRoot = await fs.realpath(fileURLToPath(new URL('../../core', import.meta.url)));
  const deckDir = path.join(f.root, 'another-deck'); await fs.mkdir(deckDir, { mode: 0o700 });
  await saveLocalProject({ projectRoot, deckDir, board: 'main', zeroFootprint: true, profiles: [] });
 }
 const input = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'), output = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
 Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true }); Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
 try { await expect(launchNativeCodex(f.project, 'test')).rejects.toThrow(/observer|overlaps/i); }
 finally { if (input) Object.defineProperty(process.stdin, 'isTTY', input); else delete (process.stdin as any).isTTY; if (output) Object.defineProperty(process.stdout, 'isTTY', output); else delete (process.stdout as any).isTTY; }
});
it.each(['symlink', 'hardlink'])('rejects %s auth enrollment before granting native authority', async kind => {
 const f = await setup(); const alias = path.join(f.project, 'credential-alias');
 if (kind === 'symlink') { await fs.rename(f.auth, alias); await fs.symlink(alias, f.auth); } else await fs.link(f.auth, alias);
 await expect(enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high')).rejects.toThrow(/Unsafe/);
});
it.each(['symlink', 'hardlink'])('rejects %s added after enrollment before preflight or native launch', async kind => {
 const f = await setup(); await enrollNativeCodex(f.project, 'test', f.profile, '/synthetic', 'gpt-6-astra', 'high');
 const alias = path.join(f.project, 'credential-alias');
 if (kind === 'symlink') { await fs.rename(f.auth, alias); await fs.symlink(alias, f.auth); } else await fs.link(f.auth, alias);
 const input = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'), output = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
 Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true }); Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
 try { await expect(launchNativeCodex(f.project, 'test')).rejects.toThrow(/Unsafe/); }
 finally { if (input) Object.defineProperty(process.stdin, 'isTTY', input); else delete (process.stdin as any).isTTY; if (output) Object.defineProperty(process.stdout, 'isTTY', output); else delete (process.stdout as any).isTTY; }
});
