import { expect, it } from 'vitest';
import { runDaemonLoops, type DaemonHealth } from '../src/daemon-loops.js';

it('continues single-flight capture during a slow refresh and collects shutdown', async () => {
 const controller = new AbortController(); let captures = 0; let renders = 0; let collected = false;
 const health: DaemonHealth[] = [];
 await runDaemonLoops({
  signal: controller.signal, intervalMs: 1,
  capture: async () => { captures++; if (captures === 3) controller.abort(); },
  refresh: async signal => {
   renders++;
   await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
   collected = true;
  },
  publishHealth: async state => { health.push(state); },
 });
 expect(captures).toBe(3); expect(renders).toBe(1); expect(collected).toBe(true);
 expect(health.some(s => s.refresh.running && !!s.capture.lastCompletedAt)).toBe(true);
 expect(health.at(-1)).toMatchObject({ capture: { running: false }, refresh: { running: false } });
});

it('reports a bounded error, recovers on a later poll, and never overlaps capture calls', async () => {
 const controller = new AbortController(); let calls = 0; let inFlight = 0; let maximum = 0;
 const health: DaemonHealth[] = [];
 await runDaemonLoops({
  signal: controller.signal, intervalMs: 1,
  capture: async () => {
   inFlight++; maximum = Math.max(maximum, inFlight); calls++;
   try { if (calls === 1) throw Error('x'.repeat(2000)); if (calls === 3) controller.abort(); }
   finally { inFlight--; }
  },
  refresh: async () => {}, publishHealth: async state => { health.push(state); },
 });
 expect(maximum).toBe(1);
 expect(health.some(s => s.capture.lastError?.length === 1000)).toBe(true);
 expect(health.at(-1)?.capture.lastError).toBeUndefined();
});

it('aborts and collects the other loop if publishing service health fails', async () => {
 const controller = new AbortController(); let calls = 0;
 await expect(runDaemonLoops({
  signal: controller.signal, capture: async () => { calls++; }, refresh: async () => { calls++; },
  publishHealth: async () => { throw Error('health storage unavailable'); },
 })).rejects.toThrow('health storage unavailable');
 expect(calls).toBe(0);
});
