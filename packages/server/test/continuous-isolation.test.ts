import { describe, expect, it } from 'vitest';
import { buildSafeAbsolutePathEnv } from '../src/runner.js';
import { defaultExtraBinaryPaths } from '@contextdeck/core';

describe('continuous context process isolation', () => {
  it('never adds host CLI directories to an explicitly supplied search path', () => {
    expect(buildSafeAbsolutePathEnv({ HOME: '/fixture/home', PATH: '/fixture/bin:relative' })).toBe('/fixture/bin');
    expect(defaultExtraBinaryPaths('codex', '/fixture/home')).toEqual(['/fixture/home/.local/bin/codex']);
  });
});

it('blocks real daemon commands and live provider traffic before execution', async () => {
  const { spawnSync } = await import('node:child_process');
  expect(() => spawnSync('/usr/bin/systemctl', ['status'])).toThrow('Test isolation blocked');
  expect(() => spawnSync('/usr/local/bin/codex', ['--version'])).toThrow('Test isolation blocked');
  expect(() => fetch('https://api.openai.com/v1/responses')).toThrow('Test isolation blocked');
  expect(() => spawnSync('/bin/sh', ['-c', '/usr/bin/systemctl status'])).toThrow('Test isolation blocked');
  const child = spawnSync(process.execPath, ['-e', `try { require('node:child_process').spawnSync('/usr/bin/systemctl', ['status']); process.exit(1); } catch { process.stdout.write('blocked'); }`], { env: {}, encoding: 'utf8' });
  expect(child.status).toBe(0); expect(child.stdout).toBe('blocked');
  expect(process.env.HOME).toContain('cdeck-test-isolation-');
  expect(process.env.CURSOR_CONFIG_DIR).toContain(process.env.HOME);
});

it('admits only fixture archive inspection and rejects extraction or option injection', async () => {
  const { spawnSync, execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { gzipSync } = await import('node:zlib');
  const archive = path.join(process.env.CONTEXTDECK_TEST_ROOT!, 'empty-inspection.tgz');
  const manifest = Buffer.from('{"name":"fixture"}\n');
  const header = Buffer.alloc(512);
  header.write('package/package.json');
  header.write('0000600\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
  header.write(manifest.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136); header.fill(32, 148, 156); header.write('0', 156);
  header.write([...header].reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  await fs.writeFile(archive, gzipSync(Buffer.concat([header, manifest, Buffer.alloc(512 - manifest.length + 1024)])));
  try {
    expect(spawnSync('/usr/bin/tar', ['-tzf', archive]).status).toBe(0);
    expect(spawnSync('/usr/bin/tar', ['-xOzf', archive, 'package/package.json'], { encoding: 'utf8' }).stdout).toBe(manifest.toString());
    expect((await promisify(execFile)('/usr/bin/tar', ['-xOzf', archive, 'package/package.json'])).stdout).toBe(manifest.toString());
    expect(() => spawnSync('/usr/bin/tar', ['-xzf', archive])).toThrow('Test isolation blocked');
    expect(() => spawnSync('/usr/bin/tar', ['-xOzf', archive, 'package/other.json'])).toThrow('Test isolation blocked');
    expect(() => spawnSync('/usr/bin/tar', ['-tzf', archive, '--checkpoint-action=exec=false'])).toThrow('Test isolation blocked');
    expect(() => spawnSync('/usr/bin/tar', ['-tzf', archive], { env: { ...process.env, TAR_OPTIONS: '--checkpoint-action=exec=false' } })).toThrow('Test isolation blocked');
    expect(() => spawnSync('/usr/bin/tar', ['-tzf', '/etc/passwd'])).toThrow('Test isolation blocked');
  } finally { await fs.rm(archive); }
});
