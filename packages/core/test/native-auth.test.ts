import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';
import { readNativeAuth } from '../src/native-auth.js';
it('rejects credential symlinks, hardlinks, public mode, non-subscription and corrupt input without echoing contents', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-auth-'));
  try {
    const file = path.join(root, 'auth.json'); const good = JSON.stringify({ auth_mode: 'chatgpt', tokens: { synthetic: 'stand-in' } });
    await fs.writeFile(file, good, { mode: 0o600 }); expect((await readNativeAuth(file)).toString()).toBe(good);
    await fs.symlink(file, path.join(root, 'alias')); await expect(readNativeAuth(path.join(root, 'alias'))).rejects.toThrow();
    await fs.link(file, path.join(root, 'hard')); await expect(readNativeAuth(file)).rejects.toThrow(/Unsafe/); await fs.unlink(path.join(root, 'hard'));
    await fs.chmod(file, 0o644); await expect(readNativeAuth(file)).rejects.toThrow(/Unsafe/); await fs.chmod(file, 0o600);
    await fs.writeFile(file, 'PRIVATE_STAND_IN_INVALID_JSON'); await expect(readNativeAuth(file)).rejects.toThrow('Invalid subscription credential document.');
    await fs.writeFile(file, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'synthetic' })); await expect(readNativeAuth(file)).rejects.toThrow(/ChatGPT/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
