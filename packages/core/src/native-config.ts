import { spawnNativeGuarded } from './native-spawn.js';
import { SecurityError } from './errors.js';
import { isDeepStrictEqual } from 'node:util';

const empty = (v: unknown) => v == null || (typeof v === 'object' && Object.keys(v).length === 0);
export function assertNativeRequirements(requirements: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(requirements)) {
    if (value == null) continue;
    if (key === 'allowedLoginMethods' && JSON.stringify(value) === '["chatgpt"]') continue;
    throw new SecurityError(`Unsupported mandatory native requirement: ${key}. Policy is not bypassed.`);
  }
}
/** Native-persisted trust/presentation state only, never executable settings. */
export function assertNativeUserConfig(user: any, project: string, interactive = false): void {
  const record = (v: any) => v != null && typeof v === 'object' && !Array.isArray(v);
  const safeHooksState = (v: any) => v == null || (record(v) && Object.keys(v).every(k => k === 'state') && (v.state === undefined || (record(v.state) && Object.values(v.state).every((entry: any) => record(entry) && Object.keys(entry).every(k => ['trusted_hash', 'enabled'].includes(k)) && (entry.trusted_hash === undefined || /^sha256:[a-f0-9]{64}$/.test(entry.trusted_hash)) && (entry.enabled === undefined || typeof entry.enabled === 'boolean')))));
  const safeTui = (v: any) => v == null || (record(v) && Object.keys(v).every(k => ['animations', 'screen_reader_detection_done', 'model_availability_nux'].includes(k)));
  if (!record(user) || !Object.keys(user).every(k => ['projects', ...(interactive ? ['tui', 'hooks'] : [])].includes(k)) || !(empty(user.projects) || isDeepStrictEqual(user.projects, { [project]: { trust_level: 'trusted' } })) || !safeHooksState(user.hooks) || !safeTui(user.tui)) throw new SecurityError('Unreviewed native configuration layer.');
}
export function assertNativeConfig(response: any, project: string, interactive = false): void {
  const c = response?.config;
  if (!c || !Array.isArray(response.layers)) throw new SecurityError('Missing native effective configuration.');
  for (const layer of response.layers) {
    if (layer.disabledReason) continue;
    const type = layer.name?.type;
    if (type === 'sessionFlags') continue;
    if (!['user', 'system'].includes(type)) throw new SecurityError('Unsupported native configuration layer.');
    if (!empty(layer.config)) {
      if (type !== 'user') throw new SecurityError('Unreviewed native configuration layer.');
      assertNativeUserConfig(layer.config, project, interactive);
    }
  }
  const overrides = response.layers.find((l: any) => l.name?.type === 'sessionFlags')?.config;
  const checkOverrides = (expected: any, actual: any) => {
    for (const [key, value] of Object.entries(expected ?? {})) {
      if (value && typeof value === 'object' && !Array.isArray(value)) checkOverrides(value, actual?.[key]);
      else if (!isDeepStrictEqual(value, actual?.[key])) throw new SecurityError('Native effective override drift.');
    }
  };
  checkOverrides(overrides, c);
  const withoutNulls = (v: any): any => Array.isArray(v) ? v.map(withoutNulls) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, value]) => value != null).map(([k, value]) => [k, withoutNulls(value)])) : v;
  if (overrides?.permissions && !isDeepStrictEqual(withoutNulls(c.permissions), withoutNulls(overrides.permissions))) throw new SecurityError('Native effective permission profile drift.');
  if (c.default_permissions !== 'contextdeck' || c.approval_policy !== 'never' || c.forced_login_method !== 'chatgpt' || c.model_provider !== 'openai' || c.allow_login_shell !== false || c.project_doc_max_bytes !== 0 || JSON.stringify(c.project_root_markers) !== '[]' || c.web_search !== 'disabled') throw new SecurityError('Native policy drift.');
  if ((c.chatgpt_base_url != null && c.chatgpt_base_url !== 'https://chatgpt.com/backend-api/') || c.openai_base_url != null) throw new SecurityError('Unsupported native endpoint.');
  for (const key of ['mcp_servers', 'plugins', 'marketplaces', 'model_providers', 'apps', ...(interactive ? [] : ['hooks']), 'agents', 'notify', 'model_instructions_file', 'developer_instructions', 'instructions', 'experimental_thread_store_endpoint', 'experimental_thread_store', 'otel', 'tools', 'browser_use', 'computer_use', 'desktop', 'realtime', 'orchestrator']) if (!empty(c[key])) throw new SecurityError(`Unsupported native inventory: ${key}.`);
  if (interactive && c.hooks && Object.keys(c.hooks).some(k => k !== 'state')) throw new SecurityError('Unsupported native hook inventory.');
  if (c.features?.hooks !== interactive || c.features?.plugins !== false || c.features?.remote_plugin !== false || c.features?.skip_host_skill_discovery !== true || c.skills?.include_instructions !== false || c.skills?.bundled?.enabled !== false || c.cloud?.skills?.enabled !== false || c.shell_environment_policy?.inherit !== 'none' || JSON.stringify(c.shell_environment_policy?.set) !== '{"PATH":"/usr/bin:/bin"}') throw new SecurityError('Native extension or environment policy drift.');
}

export interface NativeProcessInput { binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }
/** Bounded pipe transport. No shell, inherited fd, provider retry or permission fallback. */
export async function nativeProcess(input: NativeProcessInput, stdin = '', timeoutMs = 30_000): Promise<{ stdout: string; code: number }> {
  if (input.signal?.aborted) throw new SecurityError('Native execution cancelled before preflight.');
  return new Promise((resolve, reject) => {
    const { child } = spawnNativeGuarded(input.binary, input.args, { cwd: input.cwd, env: input.env });
    let stdout = ''; let failed = false;
    const fail = () => { failed = true; if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
    const timer = setTimeout(fail, timeoutMs);
    input.signal?.addEventListener('abort', fail, { once: true });
    child.once('close', () => input.signal?.removeEventListener('abort', fail));
    child.stderr!.resume();
    child.stdout!.on('data', data => { stdout += data.toString(); if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) fail(); });
    child.on('error', () => { clearTimeout(timer); reject(new SecurityError('Native process failed to start.')); });
    child.on('close', code => { clearTimeout(timer); if (failed) reject(new SecurityError('Native process exceeded time or output limit.')); else resolve({ stdout, code: code ?? -1 }); });
    child.stdin!.on('error', () => {}); child.stdin!.end(stdin);
  });
}

export async function preflightNative(input: NativeProcessInput, interactive = false): Promise<Record<string, unknown>> {
  const startup = await nativeProcess({ ...input, args: ['app-server', '--print-startup-config', ...input.args] });
  if (startup.code !== 0) throw new SecurityError('Native startup policy check failed.');
  const parsed = JSON.parse(startup.stdout);
  if (parsed.appServerVersion !== '0.164.0' || !parsed.configRequirements?.requirements) throw new SecurityError('Unsupported startup contract.');
  assertNativeRequirements(parsed.configRequirements.requirements);
  if (input.signal?.aborted) throw new SecurityError('Native execution cancelled before preflight.');
  return new Promise((resolve, reject) => {
    const { child } = spawnNativeGuarded(input.binary, ['app-server', '--stdio', ...input.args], { cwd: input.cwd, env: input.env });
    let buffer = ''; let bytes = 0; let settled = false;
    const done = (error?: Error, result?: Record<string, unknown>) => {
      if (settled) return; settled = true; clearTimeout(timer);
      const finish = () => error ? reject(error) : resolve(result!);
      if (child.exitCode !== null || child.signalCode !== null) { finish(); return; }
      child.once('close', finish);
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      else reject(error ?? new SecurityError('Native process failed.'));
    };
    const timer = setTimeout(() => done(new SecurityError('Native config preflight timed out.')), 30_000);
    const abort = () => done(new SecurityError('Native config preflight cancelled.'));
    input.signal?.addEventListener('abort', abort, { once: true });
    child.once('close', () => input.signal?.removeEventListener('abort', abort));
    const send = (id: number, method: string, params: object) => child.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
    child.on('error', () => done(new SecurityError('Native config preflight failed.')));
    child.on('close', () => { if (!settled) done(new SecurityError('Native config preflight ended early.')); });
    child.stdin!.on('error', () => {});
    child.stderr!.resume();
    child.stdout!.on('data', data => {
      bytes += data.length; if (bytes > 2 * 1024 * 1024) return done(new SecurityError('Native config response is oversized.'));
      buffer += data.toString();
      while (buffer.includes('\n')) {
        const end = buffer.indexOf('\n'); const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.error) throw new SecurityError('Native config request rejected.');
          if (msg.id === 1) { child.stdin!.write('{"method":"initialized"}\n'); send(2, 'config/read', { includeLayers: true, cwd: input.cwd }); }
          if (msg.id === 2) { assertNativeConfig(msg.result, input.cwd, interactive); done(undefined, msg.result); }
        } catch { return done(new SecurityError('Native effective configuration is incompatible.')); }
      }
    });
    send(1, 'initialize', { clientInfo: { name: 'contextdeck_native', version: '1' }, capabilities: { experimentalApi: true } });
  });
}
