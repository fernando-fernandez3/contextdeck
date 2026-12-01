import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { SecurityError } from './errors.js';

// Actual Linux x86_64 native executable, rust-v0.164.0 / 6aaac694803004a63c6f393d153c96d22521a6b9.
export const NATIVE_CODEX_SHA256 = 'b93f6811d3f653f0fb83be4050d857fb9abbb111dfa2ce160563327daff7f306';
export async function verifyNativeExecutable(binary: string): Promise<void> {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new SecurityError('Native Codex requires verified Linux x86_64.');
  if (!path.isAbsolute(binary) || await fs.realpath(binary) !== binary) throw new SecurityError('Native executable must be canonical.');
  const handle = await fs.open(binary, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.mode & 0o022) throw new SecurityError('Unsafe native executable.');
    const digest = crypto.createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk);
    if (digest.digest('hex') !== NATIVE_CODEX_SHA256) throw new SecurityError('Unsupported native executable digest.');
  } finally { await handle.close(); }
}
const contains = (a: string, b: string) => a === b || b.startsWith(a + '/');
const overlaps = (a: string, b: string) => contains(a, b) || contains(b, a);

/** Configuration inputs only, not an execution authorization. Callers must validate the
 * effective native config, protected enrollment and measured host policy before launch.
 * Named profiles start restricted (permissions.rs); :minimal supplies loader symlinks.
 * /proc is a fresh sandbox PID namespace, not the host procfs (bwrap.rs).
 */
export function nativePolicyArgs(input: { binary: string; project: string; protectedRoots: string[]; mode: 'interactive' | 'question' | 'backfill' }): string[] {
  const { binary, project, protectedRoots, mode } = input;
  for (const p of [binary, project, ...protectedRoots]) if (!path.isAbsolute(p) || path.normalize(p) !== p || p === '/') throw new SecurityError('Native policy paths must be absolute and normalized.');
  const runtimeRoots = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/dev', '/proc', '/etc', '/run', '/nix'];
  if ([...protectedRoots, binary, ...runtimeRoots].some(root => overlaps(project, root)) || protectedRoots.some(root => runtimeRoots.some(runtime => overlaps(root, runtime)))) throw new SecurityError('Project, runtime and authority roots overlap.');
  const filesystem: Record<string, string> = { ':minimal': 'read', '/etc': 'deny', '/run/current-system/sw': 'deny', '/nix/store': 'deny', '/dev/tty': 'deny', [binary]: 'read', [project]: mode === 'interactive' ? 'write' : 'read' };
  for (const root of protectedRoots) filesystem[root] = 'deny';
  const settings = [
    'default_permissions="contextdeck"', 'project_root_markers=[]', 'approval_policy="never"', 'forced_login_method="chatgpt"', 'model_provider="openai"',
    'allow_login_shell=false', 'project_doc_max_bytes=0', 'web_search="disabled"',
    'skills.include_instructions=false', 'skills.bundled.enabled=false', 'cloud.skills.enabled=false',
    'features.skip_host_skill_discovery=true',
    'shell_environment_policy.inherit="none"', 'shell_environment_policy.set={PATH="/usr/bin:/bin"}',
    'permissions.contextdeck.filesystem={' + Object.entries(filesystem).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(',') + '}',
    'permissions.contextdeck.network.enabled=false',
  ];
  for (const feature of ['hooks', 'plugins', 'plugin_hooks', 'remote_plugin', 'recommended_plugins', 'apps', 'connectors', 'remote_control', 'daemon_auto_start', 'multi_agent', 'multi_agent_v2', 'memories', 'memory_tool', 'shell_snapshot', 'shell_snapshot_v2', 'code_mode', 'js_repl', 'browser_use', 'computer_use', 'request_permissions', 'request_permissions_tool', 'request_rule']) settings.push(`features.${feature}=false`);
  return settings.flatMap(value => ['-c', value]);
}
