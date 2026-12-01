import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, it, expect } from 'vitest';
import { readNativeIncrement } from '../src/native-reader.js';
import { nativeInitialState } from '../src/native-parser.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
it('reads bounded incremental bytes, preserves UTF-8 and detects same-inode rewriting', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-reader-')); roots.push(root);
  const file = path.join(root, 'rollout.jsonl'); const content = 'a'.repeat(256 * 1024 - 1) + '✓tail\n';
  await fs.writeFile(file, content, { mode: 0o600 });
  const initial = nativeInitialState(); const first = await readNativeIncrement(file, root, initial);
  expect(first.chunk).toBe('a'.repeat(256 * 1024 - 1));
  const saved = { ...initial, ...first }; const second = await readNativeIncrement(file, root, saved);
  expect(second.chunk).toBe('✓tail\n');
  const handle = await fs.open(file, 'r+'); await handle.write('b', 0); await handle.close();
  await expect(readNativeIncrement(file, root, saved)).rejects.toThrow(/rewritten/);
});
it('rejects replacement, truncation, symlink and hardlink source aliases', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-reader-')); roots.push(root);
  const file = path.join(root, 'rollout.jsonl'); await fs.writeFile(file, 'first\n', { mode: 0o600 });
  const state = { ...nativeInitialState(), ...await readNativeIncrement(file, root, nativeInitialState()) };
  await fs.writeFile(file, 'x'); await expect(readNativeIncrement(file, root, state)).rejects.toThrow(/truncated/);
  // Keep the old inode allocated. Unlink+recreate may recycle both inode and
  // birth time within one filesystem clock tick, so it does not guarantee a
  // different observable file identity (especially on WSL).
  await fs.rename(file, path.join(root, 'previous.jsonl'));
  await fs.writeFile(file, 'first\n', { mode: 0o600 });
  expect((await fs.stat(file)).ino).not.toBe((await fs.stat(path.join(root, 'previous.jsonl'))).ino);
  await expect(readNativeIncrement(file, root, state)).rejects.toThrow(/replaced/);
  await fs.link(file, path.join(root, 'hard')); await expect(readNativeIncrement(file, root, nativeInitialState())).rejects.toThrow(/Unsafe/);
  await fs.symlink(file, path.join(root, 'sym')); await expect(readNativeIncrement(path.join(root, 'sym'), root, nativeInitialState())).rejects.toThrow();
});
