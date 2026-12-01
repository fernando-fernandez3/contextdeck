// Deterministic tests may execute fixture providers only. Never contact a live model endpoint.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const root = process.env.CONTEXTDECK_TEST_ROOT;
if (!root || !path.isAbsolute(root)) throw new Error('Test process guard requires an isolated root');
const guardPath = __filename;
const canonical = value => { try { return fs.realpathSync(value); } catch { return null; } };
const allowed = new Set([process.execPath, '/usr/bin/git', '/usr/bin/ps', '/bin/ps', '/usr/bin/mkfifo', '/usr/bin/python3', path.join(root, 'bin/pnpm')].map(canonical).filter(Boolean));
function check(command, args = [], options = {}) {
  if (options.shell) throw new Error('Test isolation blocked shell execution');
  const name = path.basename(String(command));
  if (['launchctl', 'systemctl', 'service'].includes(name)) throw new Error(`Test isolation blocked daemon executable: ${name}`);
  const candidates = path.isAbsolute(command) ? [command] : ((options.env || process.env).PATH || '').split(path.delimiter).map(d => path.join(d, command));
  const found = candidates.find(p => fs.existsSync(p));
  const resolved = found && canonical(found);
  // Missing executables must keep ENOENT semantics for dependency tests.
  if (!resolved && !['codex', 'claude', 'agy', 'agent', 'cursor', 'grok'].includes(name)) return;
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const trustedBrowser = browsers && resolved?.startsWith(canonical(browsers) + path.sep) && ['chrome', 'headless_shell', 'chrome-headless-shell'].includes(name);
  const trustedBuildTool = name === 'esbuild' && resolved?.startsWith(path.resolve(__dirname, '../node_modules') + path.sep);
  // Package inspection may list a fixture archive or read its manifest to stdout.
  // Do not admit extraction, arbitrary flags, or TAR_OPTIONS command injection.
  const trustedArchiveRead = resolved === canonical('/usr/bin/tar') &&
    ((args.length === 2 && args[0] === '-tzf') || (args.length === 3 && args[0] === '-xOzf' && args[2] === 'package/package.json')) &&
    canonical(args[1])?.startsWith(root + path.sep) && !(options.env || process.env).TAR_OPTIONS;
  if (!resolved || !(trustedArchiveRead || trustedBuildTool || allowed.has(resolved) || resolved.startsWith(root + path.sep) || trustedBrowser)) throw new Error(`Test isolation blocked executable: ${name}`);
}
function guardedOptions(options) {
  return { ...options, env: { ...(options?.env ?? process.env), CONTEXTDECK_TEST_ROOT: root, NODE_OPTIONS: `--require=${guardPath}` } };
}
for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const original = cp[method];
  cp[method] = function(command, args, options, ...rest) {
    if (!Array.isArray(args)) { rest = options === undefined ? rest : [options, ...rest]; options = args; args = []; }
    check(command, args, options);
    return original.call(this, command, args, guardedOptions(options), ...rest);
  };
  const custom = require('node:util').promisify.custom;
  if (original[custom]) cp[method][custom] = function(command, args, options) {
    check(command, args, options);
    return original[custom].call(this, command, args, guardedOptions(options));
  };
}
for (const method of ['exec', 'execSync']) cp[method] = () => { throw new Error('Test isolation blocked shell execution'); };
function checkHost(value) {
  const host = String(value || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (host && !['localhost', '127.0.0.1', '::1', '0.0.0.0', 'registry.npmjs.org'].includes(host)) {
    throw new Error(`Test isolation blocked outbound host: ${host}`);
  }
}
const originalFetch = globalThis.fetch;
globalThis.fetch = function(input, ...args) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  checkHost(url.hostname);
  return originalFetch(input, ...args);
};
for (const mod of ['node:http', 'node:https']) {
  const http = require(mod);
  for (const method of ['request', 'get']) {
    const original = http[method];
    http[method] = function(input, ...args) {
      const opts = typeof input === 'string' || input instanceof URL ? new URL(input) : input;
      checkHost(opts.hostname || opts.host);
      return original.call(this, input, ...args);
    };
  }
}
syncBuiltinESMExports();
