import fs from 'node:fs/promises';
import path from 'node:path';

const STALE_LOCK_MS = 30_000;
const RETRY_DELAY_MS = 25;
const MAX_WAIT_MS = 10_000;

/**
 * Multi-process atomic lockfile primitive using `O_CREAT | O_EXCL` ('wx').
 * Recovers automatically from dead-PID or stale (>30s) locks without data loss.
 */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + MAX_WAIT_MS;
  const payload = JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n';

  let acquired = false;
  while (!acquired) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;

      // Inspect existing lock to detect dead owner or stale lock
      let stale = false;
      try {
        const st = await fs.stat(lockPath);
        const raw = await fs.readFile(lockPath, 'utf8').catch(() => '');
        const parsed = raw ? (JSON.parse(raw) as { pid?: number; createdAt?: number }) : {};
        const ageMs = Date.now() - (parsed.createdAt ?? st.mtimeMs);
        if (ageMs > STALE_LOCK_MS) {
          stale = true;
        } else if (typeof parsed.pid === 'number' && parsed.pid > 0 && parsed.pid !== process.pid) {
          try {
            process.kill(parsed.pid, 0);
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException)?.code === 'ESRCH') {
              stale = true;
            }
          }
        }
      } catch {
        // Lock disappeared mid-read; retry immediately
      }

      if (stale) {
        await fs.rm(lockPath, { force: true }).catch(() => {});
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring lock "${lockPath}" after ${MAX_WAIT_MS}ms.`);
      }
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  }

  try {
    return await fn();
  } finally {
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}
