import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SecurityError } from './errors.js';
import { nativePolicyArgs, verifyNativeExecutable } from './native-policy.js';
import { preflightNative } from './native-config.js';
import { executeSupervisedCommand, readProcessGroupIdentitySync, type SupervisedCommandResult } from './process.js';
import { nativeParentStart, recoverNativeRuns } from './native-recovery.js';
import { assertNativeScratch, assertOutsideMappedProjects } from './native-placement.js';
import { readNativeAuth, temporaryNativeAuth } from './native-auth.js';
import { NativeAnswerSession } from './native-answer.js';
import { verifyNativeBoundary } from './native-boundary.js';

export interface NativeRunnerInput {
  binary: string; scratchRoot: string; authFile: string; model: string; reasoning: string;
  mode: 'question' | 'backfill'; prompt: string; timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal; onSpawn?: (pid: number) => void;
}
/** Internal transport for trusted per-mode configuration. No resume, arbitrary argv,
 * model default, inherited config, shell, provider fallback or tool credential access. */
export async function runNativeEphemeral(input: NativeRunnerInput): Promise<SupervisedCommandResult & { receipt: object }> {
  if (!['question', 'backfill'].includes(input.mode) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(input.model) || !['low', 'medium', 'high', 'xhigh', 'max'].includes(input.reasoning)) throw new SecurityError('Explicit supported native mode, model and reasoning are required.');
  if (Buffer.byteLength(input.prompt) > 128 * 1024) throw new SecurityError('Native supplied context is too large.');
  await verifyNativeExecutable(input.binary);
  const rootStat = await fs.lstat(input.scratchRoot);
  if (!path.isAbsolute(input.scratchRoot) || await fs.realpath(input.scratchRoot) !== input.scratchRoot || !rootStat.isDirectory() || rootStat.uid !== process.getuid?.() || input.scratchRoot === '/tmp' || input.scratchRoot.startsWith('/tmp/')) throw new SecurityError('A canonical owned scratch root outside /tmp is required.');
  await assertNativeScratch(input.scratchRoot, { env: input.env });
  await assertOutsideMappedProjects([input.authFile], { env: input.env });
  await recoverNativeRuns(input.scratchRoot);
  const original = await readNativeAuth(input.authFile);
  let access: ReturnType<typeof temporaryNativeAuth>;
  try { access = temporaryNativeAuth(original, (input.timeoutMs ?? 180_000) + 120_000); }
  finally { original.fill(0); }
  const auth = JSON.parse(access.bytes.toString());
  const secrets: string[] = Object.values(auth.tokens).filter((v): v is string => typeof v === 'string' && v.length >= 4);
  const runRoot = await fs.mkdtemp(path.join(input.scratchRoot, 'contextdeck-native-'));
  await fs.chmod(runRoot, 0o700);
  const lease = { version: 1, parentPid: process.pid, parentStart: await nativeParentStart(process.pid), child: null as ReturnType<typeof readProcessGroupIdentitySync> };
  await fs.writeFile(path.join(runRoot, 'lease.json'), JSON.stringify(lease), { mode: 0o600, flag: 'wx' });
  const profile = path.join(runRoot, 'profile'); const cwd = path.join(runRoot, 'context'); const home = path.join(runRoot, 'home');
  let removed = false;
  try {
    for (const dir of [profile, cwd, home]) await fs.mkdir(dir, { mode: 0o700 });
    await fs.writeFile(path.join(profile, 'auth.json'), access.bytes, { mode: 0o600, flag: 'wx' });
    const env = { HOME: home, CODEX_HOME: profile, PATH: '/usr/bin:/bin', TMPDIR: runRoot };
    const args = [...nativePolicyArgs({ binary: input.binary, project: cwd, protectedRoots: [profile, home, input.authFile], mode: input.mode }), '-c', `model=${JSON.stringify(input.model)}`, '-c', `model_reasoning_effort=${JSON.stringify(input.reasoning)}`];
    const effective = await preflightNative({ binary: input.binary, args, cwd, env, signal: input.signal });
    await verifyNativeBoundary({ binary: input.binary, args, cwd, env, signal: input.signal }, profile);
    // No untrusted process can write these inputs. Recheck the exact effective config
    // immediately before execution; changes in mandatory policy are rejected too.
    const current = await preflightNative({ binary: input.binary, args, cwd, env, signal: input.signal });
    if (!isDeepStrictEqual(current, effective)) throw new SecurityError('Native preflight inputs changed.');
    await verifyNativeExecutable(input.binary);
    temporaryNativeAuth(access.bytes, input.timeoutMs ?? 180_000).bytes.fill(0);
    if (input.signal?.aborted) throw new SecurityError('Native execution cancelled before launch.');
    const session = new NativeAnswerSession({ cwd, model: input.model, reasoning: input.reasoning, prompt: input.prompt });
    const result = await executeSupervisedCommand({ parentDeathGuard: true, argv: [input.binary, 'app-server', '--stdio', ...args], cwd, env, stdin: session.initial, keepStdinOpen: true, onStdout: (chunk, send) => session.accept(chunk, send), timeoutMs: input.timeoutMs ?? 180_000, maxCaptureBytes: 256 * 1024, signal: input.signal, onSpawn: pid => {
      lease.child = readProcessGroupIdentitySync(pid);
      if (!lease.child) throw new SecurityError('Cannot establish native process recovery identity.');
      const temporary = path.join(runRoot, 'lease.next');
      const fd = fsSync.openSync(temporary, 'wx', 0o600);
      try { fsSync.writeFileSync(fd, JSON.stringify(lease)); fsSync.fsyncSync(fd); } finally { fsSync.closeSync(fd); }
      fsSync.renameSync(temporary, path.join(runRoot, 'lease.json'));
      input.onSpawn?.(pid);
    } });
    try { result.stdout = result.ok && !result.stdoutTruncated ? session.answer() : ''; }
    catch { result.ok = false; result.stdout = ''; result.stderr = 'Native response lacked a complete final assistant answer.'; }
    if (!result.stdout) result.ok = false;
    for (const secret of secrets) { result.stdout = result.stdout.split(secret).join('[REDACTED]'); result.stderr = result.stderr.split(secret).join('[REDACTED]'); }
    await fs.rm(runRoot, { recursive: true, force: true }); removed = true;
    return { ...result, receipt: { mode: input.mode, model: input.model, reasoning: input.reasoning, authMode: 'chatgptAuthTokens', credentialLifecycle: 'non-refreshing-access-only', profileRemoved: true, configLayers: (effective as any).layers.map((l: any) => l.name.type) } };
  } finally {
    if (!removed) await fs.rm(runRoot, { recursive: true, force: true });
    access.bytes.fill(0);
  }
}
