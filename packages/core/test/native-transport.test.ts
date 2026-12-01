import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runNativeEphemeral } from '../src/native-runner.js';
const fixture = vi.hoisted(() => ({ seen: [] as any[], expired: false }));
vi.mock('../src/native-policy.js', () => ({ verifyNativeExecutable: async () => {}, nativePolicyArgs: () => [] }));
vi.mock('../src/native-config.js', () => ({ preflightNative: async () => ({ layers: [] }) }));
vi.mock('../src/native-boundary.js', () => ({ verifyNativeBoundary: async () => {} }));
vi.mock('../src/process.js', async importOriginal => ({ ...await importOriginal<any>(), executeSupervisedCommand: async (input: any) => {
 const auth = JSON.parse(await fs.readFile(path.join(input.env.CODEX_HOME, 'auth.json'), 'utf8'));
 fixture.seen.push(auth);
 const events = [
  { id: 1, result: {} }, { id: 2, result: { thread: { id: 'test', ephemeral: true }, model: 'gpt-6-astra', modelProvider: 'openai' } },
  { id: 3, result: { turn: { id: 'turn' } } },
  { method: 'item/completed', params: { threadId: 'test', turnId: 'turn', item: { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'SQLite is selected.' } } },
  { method: 'turn/completed', params: { threadId: 'test', turn: { id: 'turn', status: 'completed', error: null } } },
 ];
 for (const e of events) input.onStdout?.(JSON.stringify(e) + '\n', () => {});
 return { stdout: events.map(x => JSON.stringify(x)).join('\n') + '\n', stderr: '', ok: true, code: 0, signal: null, timedOut: false, aborted: false, terminated: true, stdoutTruncated: false, stderrTruncated: false };
} }));
const roots: string[] = [];
afterEach(async () => { fixture.seen.length = 0; for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function setup(exp = Math.floor(Date.now() / 1000) + 3600) {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transport-')); roots.push(root);
 const scratchRoot = path.join(root, 'native-runs'); await fs.mkdir(scratchRoot, { mode: 0o700 });
 const authFile = path.join(root, 'source.json');
 const source = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.synthetic`, id_token: 'synthetic-id', account_id: 'test', refresh_token: 'SYNTHETIC_REFRESH_NEVER_COPY' } });
 await fs.writeFile(authFile, source, { mode: 0o600 });
 return { input: { scratchRoot, env: { CONTEXTDECK_HOME: root }, authFile, binary: '/fixture', mode: 'question' as const, model: 'gpt-6-astra', reasoning: 'high', prompt: 'Synthetic' }, source };
}
it('normal transport never supplies refresh capability to concurrent disposable native clients', async () => {
 const { input, source } = await setup();
 const results = await Promise.all([runNativeEphemeral(input), runNativeEphemeral(input)]);
 expect(results.every(r => r.ok && r.stdout === 'SQLite is selected.')).toBe(true);
 expect(fixture.seen).toHaveLength(2);
 for (const auth of fixture.seen) expect(auth).toMatchObject({ auth_mode: 'chatgptAuthTokens', tokens: { refresh_token: '' } });
 expect(await fs.readFile(input.authFile, 'utf8')).toBe(source);
 expect((await fs.readdir(input.scratchRoot)).filter(n => n.startsWith('contextdeck-native-'))).toEqual([]);
});
it('expiry rejects before any fixture provider call', async () => {
 const { input } = await setup(Math.floor(Date.now() / 1000) + 1);
 await expect(runNativeEphemeral(input)).rejects.toThrow(/expires/);
 expect(fixture.seen).toHaveLength(0);
});

it('rejects a mapped writable descendant before a disposable credential reaches the provider', async () => {
 const { input } = await setup();
 const project = path.join(input.env.CONTEXTDECK_HOME, 'project');
 const deckDir = path.join(input.env.CONTEXTDECK_HOME, 'deck');
 const scratchRoot = path.join(project, 'runner');
 for (const p of [project, deckDir, scratchRoot]) await fs.mkdir(p, { mode: 0o700 });
 const { saveLocalProject } = await import('../src/local-projects.js');
 await saveLocalProject({ projectRoot: project, deckDir, board: 'main', zeroFootprint: true, profiles: [] }, { env: input.env });
 let rejected = false;
 try { await runNativeEphemeral({ ...input, scratchRoot }); } catch { rejected = true; }
 expect(fixture.seen).toHaveLength(0); expect(rejected).toBe(true);
});
