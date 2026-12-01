import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SecurityError } from './errors.js';
import type { NativeState } from './native-parser.js';
const hash = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
/** Incremental parsing with bounded full-prefix integrity verification. The 16 MiB
 * fresh-thread limit is explicit: no unbounded scan or silent source rotation. */
export async function readNativeIncrement(file: string, root: string, state: NativeState, verifyOnly = false): Promise<{ chunk: string; offset: number; prefixHash: string; sourceIdentity: string }> {
  if (!file.startsWith(root + path.sep) || await fs.realpath(root) !== root || await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new SecurityError('Native source escapes its canonical profile.');
  const handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077 || st.size > 16 * 1024 * 1024) throw new SecurityError('Unsafe native source or supported size limit exceeded.');
    const sourceIdentity = hash(`${st.dev}:${st.ino}:${st.birthtimeMs}`);
    if (state.sourceIdentity && sourceIdentity !== state.sourceIdentity || st.size < state.offset) throw new SecurityError('Native source replaced or truncated.');
    const end = verifyOnly ? state.offset : Math.min(st.size, state.offset + 256 * 1024);
    const buffer = Buffer.alloc(end); let read = 0;
    while (read < end) { const result = await handle.read(buffer, read, Math.min(65536, end - read), read); if (!result.bytesRead) throw new SecurityError('Native source truncated during read.'); read += result.bytesRead; }
    if (state.offset && hash(buffer.subarray(0, state.offset)) !== state.prefixHash) throw new SecurityError('Native source rewritten in place.');
    let offset = end;
    // Preserve UTF-8 boundaries across physical chunks without losing a partial JSON tail.
    if (!verifyOnly && end < st.size) { let n = end - 1; while (n >= state.offset && (buffer[n] & 0xc0) === 0x80) n--; if (n >= state.offset) { const first = buffer[n]; const needed = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1; if (end - n < needed) offset = n; } }
    const current = await fs.lstat(file);
    if (current.ino !== st.ino || current.dev !== st.dev || current.size < offset || await fs.realpath(path.dirname(file)) !== path.dirname(file)) throw new SecurityError('Native source changed during read.');
    const chunk = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(state.offset, offset));
    return { chunk, offset, sourceIdentity, prefixHash: hash(buffer.subarray(0, offset)) };
  } finally { await handle.close(); }
}
