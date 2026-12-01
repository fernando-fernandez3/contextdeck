import { setTimeout as delay } from 'node:timers/promises';

export interface DaemonLoopHealth {
  running: boolean;
  lastStartedAt?: string;
  lastCompletedAt?: string;
  lastError?: string;
}
export interface DaemonHealth {
  pid: number;
  capture: DaemonLoopHealth;
  refresh: DaemonLoopHealth;
}

/** One supervisor, two single-flight loops. A slow renderer must not delay
 * observation, and shutdown must collect both loops before releasing ownership. */
export async function runDaemonLoops(options: {
  signal: AbortSignal;
  capture: (signal: AbortSignal) => Promise<unknown>;
  refresh: (signal: AbortSignal) => Promise<unknown>;
  publishHealth: (health: DaemonHealth) => Promise<void>;
  intervalMs?: number;
}): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal.addEventListener('abort', abort, { once: true });
  if (options.signal.aborted) abort();
  const health: DaemonHealth = { pid: process.pid, capture: { running: false }, refresh: { running: false } };
  let publishing = Promise.resolve();
  const publish = () => {
    // Serialize health writes and take the snapshot at write time so one loop
    // cannot publish an older view over a more recent update from the other.
    publishing = publishing.then(() => options.publishHealth(structuredClone(health)));
    return publishing;
  };
  const loop = async (name: 'capture' | 'refresh') => {
    try {
      while (!controller.signal.aborted) {
        health[name].running = true;
        health[name].lastStartedAt = new Date().toISOString();
        await publish();
        try {
          if (!controller.signal.aborted) await options[name](controller.signal);
          delete health[name].lastError;
        } catch (error) {
          if (!controller.signal.aborted) health[name].lastError = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
        } finally {
          health[name].running = false;
          health[name].lastCompletedAt = new Date().toISOString();
        }
        await publish();
        await delay(options.intervalMs ?? 1000, undefined, { signal: controller.signal }).catch(error => { if (!controller.signal.aborted) throw error; });
      }
    } catch (error) { abort(); throw error; }
  };
  try {
    const results = await Promise.allSettled([loop('capture'), loop('refresh')]);
    const failed = results.find(r => r.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  } finally { options.signal.removeEventListener('abort', abort); }
}
