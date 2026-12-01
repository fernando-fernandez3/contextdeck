import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findLocalProject, saveLocalProject, resolveContextDeckHome, atomicWriteFile, SecurityError, verifyNativeExecutable, nativePolicyArgs, preflightNative, verifyNativeBoundary, ContextDeckStore, processCaptureQueue, readNativeAuth, assertOutsideMappedProjects } from '@contextdeck/core';
import { setupCaptureHooks } from './capture-setup.js';
import { validateNativeObserverInstallation, validateNativeObserverProfile } from './native-observer.js';

const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);
export async function enrollNativeCodex(project: string, id: string, profileRoot: string, binary: string, model: string, reasoning: string): Promise<void> {
  process.umask(0o077);
  const binding = findLocalProject(project);
  if (!binding?.zeroFootprint || binding.projectRoot !== await fs.realpath(project)) throw new SecurityError('Native capture requires an exact zero-footprint project binding.');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(model) || !['low', 'medium', 'high', 'xhigh', 'max'].includes(reasoning)) throw new SecurityError('Explicit native profile, model and reasoning are required.');
  await verifyNativeExecutable(binary);
  const home = resolveContextDeckHome();
  await assertOutsideMappedProjects([home, profileRoot, binding.deckDir]);
  for (const p of [profileRoot, home, binding.deckDir, binary, fileURLToPath(import.meta.url)]) if (!path.isAbsolute(p) || within(p, binding.projectRoot)) throw new SecurityError('Native authority and installed code must be outside the writable project.');
  await fs.mkdir(profileRoot, { recursive: true, mode: 0o700 });
  if (await fs.realpath(profileRoot) !== profileRoot || (await fs.stat(profileRoot)).mode & 0o077) throw new SecurityError('Native profile must be canonical and owner-private.');
  if (await fs.lstat(path.join(profileRoot, 'auth.json')).catch(() => null)) (await readNativeAuth(path.join(profileRoot, 'auth.json'))).fill(0);
  if (await fs.lstat(path.join(binding.projectRoot, '.codex')).catch(() => null)) throw new SecurityError('This native lane requires a project without a .codex configuration layer.');
  if (!(await fs.lstat(path.join(binding.projectRoot, '.git')).catch(() => null))?.isDirectory()) throw new SecurityError('This native lane requires a canonical Git project; linked worktrees and ancestor-root discovery are unsupported.');
  const prior = binding.profiles.find(p => p.id === id);
  if (!prior?.native && (await fs.readdir(profileRoot)).some(n => n !== 'auth.json')) throw new SecurityError('Enroll a fresh dedicated profile.');
  await validateNativeObserverProfile(profileRoot, id, binding.projectRoot, !!prior?.native);
  await validateNativeObserverInstallation();
  await fs.mkdir(path.join(profileRoot, 'sessions'), { mode: 0o700, recursive: true });
  await saveLocalProject({ ...binding, profiles: [...binding.profiles.filter(p => p.id !== id), { harness: 'codex', id, transcriptRoot: path.join(profileRoot, 'sessions'), native: { enrollmentId: prior?.native?.enrollmentId ?? crypto.randomUUID(), epoch: crypto.randomUUID(), profileRoot, binary, model, reasoning } }] });
  const previous = process.env.CODEX_HOME; process.env.CODEX_HOME = profileRoot;
  try { await setupCaptureHooks(project, 'codex', id); } finally { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; }
  await validateNativeObserverProfile(profileRoot, id, binding.projectRoot, true);
  const installed = findLocalProject(project)!;
  installed.profiles.find(p => p.id === id)!.native!.hooksHash = crypto.createHash('sha256').update(await fs.readFile(path.join(profileRoot, 'hooks.json'))).digest('hex');
  await saveLocalProject(installed);
}

/** Official interactive TUI with fixed protected profile/policy, never an input wrapper.
 * Owner trust excludes a malicious owner/root, but includes sandboxed same-UID model tools. */
export async function launchNativeCodex(project: string, id: string): Promise<number> {
  process.umask(0o077);
  const binding = findLocalProject(project); const profile = binding?.profiles.find(p => p.id === id && p.harness === 'codex'); const native = profile?.native;
  if (!binding || !native || !process.stdin.isTTY || !process.stdout.isTTY) throw new SecurityError('Native capture requires an enrolled official interactive TUI on a terminal.');
  await verifyNativeExecutable(native.binary);
  const home = resolveContextDeckHome(); const root = native.profileRoot;
  await assertOutsideMappedProjects([home, root, binding.deckDir]);
  await validateNativeObserverProfile(root, id, binding.projectRoot, true);
  await validateNativeObserverInstallation();
  for (const dir of [home, root]) if (await fs.realpath(dir) !== dir || (await fs.stat(dir)).uid !== process.getuid?.() || (await fs.stat(dir)).mode & 0o077) throw new SecurityError('Native authority directory is no longer private and canonical.');
  if (await fs.lstat('/etc/codex/hooks.json').catch(() => null)) throw new SecurityError('Unreviewed system hook source is unsupported.');
  const env = { HOME: path.join(root, 'isolated-home'), CODEX_HOME: root, CONTEXTDECK_HOME: home, PATH: '/usr/bin:/bin', TMPDIR: path.dirname(root), TERM: 'xterm-256color' };
  await fs.mkdir(env.HOME, { mode: 0o700, recursive: true });
  if (await fs.lstat(path.join(binding.projectRoot, '.codex')).catch(() => null)) throw new SecurityError('Native project configuration is unsupported.');
  (await readNativeAuth(path.join(root, 'auth.json'))).fill(0);
  const args = [...nativePolicyArgs({ binary: native.binary, project: binding.projectRoot, protectedRoots: [home, root], mode: 'interactive' }), '-c', 'features.hooks=true', '-c', `model=${JSON.stringify(native.model)}`, '-c', `model_reasoning_effort=${JSON.stringify(native.reasoning)}`];
  const effective = await preflightNative({ binary: native.binary, args, cwd: binding.projectRoot, env }, true);
  await verifyNativeBoundary({ binary: native.binary, args, cwd: binding.projectRoot, env }, root);
  const hooks = await fs.readFile(path.join(root, 'hooks.json'), 'utf8');
  const hooksHash = crypto.createHash('sha256').update(hooks).digest('hex');
  if (hooksHash !== native.hooksHash) throw new SecurityError('Enrolled observer changed. Re-enroll after review.');
  const launchId = crypto.randomUUID(); const directory = path.join(home, 'native-launches');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const filesystem = (effective as any).config.permissions.contextdeck.filesystem;
  const permissionProfile = { type: 'managed', file_system: { type: 'restricted', entries: Object.keys(filesystem).filter(k => k !== 'glob_scan_max_depth').sort().map(k => ({ path: k === ':minimal' ? { type: 'special', value: { kind: 'minimal' } } : { type: 'path', path: k }, access: filesystem[k] })) }, network: 'restricted' };
  const receipt = { launchId, enrollmentId: native.enrollmentId, epoch: native.epoch, bindingRevision: binding.revision, project: binding.projectRoot, profile: root, binary: native.binary, permissionProfile, hooksHash, startedAt: Date.now() };
  await atomicWriteFile(path.join(directory, `${launchId}.json`), JSON.stringify(receipt) + '\n', 0o600);
  const store = new ContextDeckStore({ deckDir: binding.deckDir, projectRoot: binding.projectRoot, env });
  let pending: Promise<unknown> | undefined;
  const processQueue = () => pending ??= processCaptureQueue(store, { env }).catch(() => {}).finally(() => { pending = undefined; });
  const timer = setInterval(processQueue, 1000);
  try { return await new Promise<number>((resolve, reject) => {
    const child = spawn(native.binary, ['--no-daemon', '--no-alt-screen', ...args], { cwd: binding.projectRoot, env: { ...env, CONTEXTDECK_NATIVE_LAUNCH: launchId }, stdio: 'inherit' });
    child.on('error', reject); child.on('exit', code => resolve(code ?? 1));
  }); } finally { clearInterval(timer); await pending; await processQueue(); }
}
