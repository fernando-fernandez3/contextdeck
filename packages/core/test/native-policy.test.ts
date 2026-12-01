import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, it, expect } from 'vitest';
import { nativePolicyArgs, verifyNativeExecutable } from '../src/native-policy.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
it('requires the pinned native executable, not a version string or launcher', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'native-policy-'))); roots.push(root);
  const file = path.join(root, 'codex'); await fs.writeFile(file, 'codex-cli 0.164.0', { mode: 0o700 });
  const expected = process.platform === 'linux' && process.arch === 'x64' ? /digest/ : /Linux x86_64/;
  await expect(verifyNativeExecutable(file)).rejects.toThrow(expected);
});
it('produces named bounded-read policy, preserves project writes only in interactive mode', () => {
  const args = nativePolicyArgs({ binary: '/opt/codex', project: '/work/project', protectedRoots: ['/private/profile', '/private/store'], mode: 'interactive' });
  expect(args).toContain('project_root_markers=[]');
  expect(args).toContain('approval_policy="never"');
  expect(args).toContain('permissions.contextdeck.network.enabled=false');
  const fsArg = args.find(x => x.startsWith('permissions.contextdeck.filesystem='))!;
  expect(fsArg).toContain('":minimal"="read"'); expect(fsArg).toContain('"/etc"="deny"'); expect(fsArg).toContain('"/work/project"="write"');
  expect(fsArg).not.toContain('"/proc"="read"');
  expect(nativePolicyArgs({ binary: '/opt/codex', project: '/work/project', protectedRoots: ['/private'], mode: 'question' }).join(' ')).not.toContain('="write"');
  expect(() => nativePolicyArgs({ binary: '/opt/codex', project: '/private', protectedRoots: ['/private/profile'], mode: 'interactive' })).toThrow(/overlap/);
  expect(() => nativePolicyArgs({ binary: '/opt/codex', project: '/usr', protectedRoots: ['/private'], mode: 'interactive' })).toThrow(/overlap/);
});
