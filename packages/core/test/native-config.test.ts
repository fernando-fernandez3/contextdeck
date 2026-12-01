import { expect, it } from 'vitest';
import { assertNativeConfig, assertNativeRequirements } from '../src/native-config.js';
const config = () => ({ config: {
  default_permissions: 'contextdeck', approval_policy: 'never', forced_login_method: 'chatgpt', model_provider: 'openai',
  allow_login_shell: false, project_doc_max_bytes: 0, project_root_markers: [], web_search: 'disabled',
  mcp_servers: {}, plugins: {}, marketplaces: {}, model_providers: {},
  skills: { include_instructions: false, bundled: { enabled: false } }, cloud: { skills: { enabled: false } },
  features: { hooks: false, plugins: false, remote_plugin: false, skip_host_skill_discovery: true },
  shell_environment_policy: { inherit: 'none', set: { PATH: '/usr/bin:/bin' } },
}, layers: [{ name: { type: 'sessionFlags' }, config: {} }, { name: { type: 'user' }, config: {} }, { name: { type: 'system' }, config: {} }] });
it('rejects inherited config tables and project layers despite empty CLI table overrides', () => {
  const c = config();
  expect(() => assertNativeConfig(c, '/project')).not.toThrow();
  for (const key of ['mcp_servers', 'plugins', 'model_providers']) {
    const unsafe = structuredClone(c); (unsafe.config as any)[key] = { inherited: { enabled: true } };
    expect(() => assertNativeConfig(unsafe, '/project')).toThrow(/inventory/);
  }
  c.layers.push({ name: { type: 'project' }, config: {} });
  expect(() => assertNativeConfig(c, '/project')).toThrow(/layer/);
});
it('allows only native project trust in the dedicated user config', () => {
  const c = config(); c.layers[1].config = { projects: { '/project': { trust_level: 'trusted' } } };
  expect(() => assertNativeConfig(c, '/project')).not.toThrow();
  c.layers[1].config = { projects: { '/other': { trust_level: 'trusted' } } };
  expect(() => assertNativeConfig(c, '/project')).toThrow(/layer/);
});
it('does not ignore incompatible mandatory requirements or endpoint and auth drift', () => {
  expect(() => assertNativeRequirements({ allowedLoginMethods: ['chatgpt'], hooks: null })).not.toThrow();
  expect(() => assertNativeRequirements({ allowedLoginMethods: ['api_key'] })).toThrow();
  expect(() => assertNativeRequirements({ hooks: { enabled: true } })).toThrow(/mandatory/);
  const c = config(); (c.config as any).chatgpt_base_url = 'http://localhost:1234';
  expect(() => assertNativeConfig(c, '/project')).toThrow(/endpoint/);
});
