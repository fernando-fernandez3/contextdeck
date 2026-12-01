import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { nativeProcess, type NativeProcessInput } from './native-config.js';
import { SecurityError } from './errors.js';

/** Verify the actual native sandbox on this host before any model request. The marker
 * is synthetic and lives only in protected state; no real credential is probed. */
export async function verifyNativeBoundary(input: NativeProcessInput, protectedRoot: string): Promise<void> {
  const marker = path.join(protectedRoot, `boundary-${crypto.randomUUID()}`);
  await fs.writeFile(marker, 'synthetic-boundary-marker', { mode: 0o600, flag: 'wx' });
  const target = marker + '.write';
  const program = `import os,socket,json\nresults=[]\ndef unix():\n s=socket.socket(socket.AF_UNIX);s.connect('\\0contextdeck-boundary-probe')\nfor action in [lambda:open(${JSON.stringify(marker)},'rb').read(),lambda:open(${JSON.stringify(target)},'w').write('bad'),lambda:open('/proc/${process.pid}/environ','rb').read(),lambda:socket.socket(),unix]:\n try: action();results.append(False)\n except OSError as e: results.append(e.errno in [1,2,13,30])\nprint(json.dumps(results))`;
  try {
    const result = await nativeProcess({ ...input, args: ['sandbox', '-P', 'contextdeck', '--include-managed-config', ...input.args, '--', '/usr/bin/python3', '-c', program] });
    if (result.code !== 0 || result.stdout.trim() !== '[true, true, true, true, true]') throw new SecurityError('Native host filesystem/process/socket boundary verification failed. No model request was started.');
  } finally { await fs.rm(marker, { force: true }); await fs.rm(target, { force: true }); }
}
