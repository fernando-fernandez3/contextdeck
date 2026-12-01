// Loaded by every test entry point before application imports. Child processes inherit the guard.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.CONTEXTDECK_TEST_ROOT) {
  const { scratchBase, browserCache } = require('./test-isolation-paths.cjs');
  const home = os.homedir();
  process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache(process.env, process.platform, home);
  const base = scratchBase(fs.realpathSync(os.tmpdir()), home);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(fs.realpathSync(base), 'cdeck-test-isolation-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { mode: 0o700 });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  // Only the invoking package manager is admitted, never the developer's provider PATH.
  const pnpm = process.env.npm_execpath;
  if (pnpm && path.isAbsolute(pnpm) && fs.existsSync(pnpm)) {
    fs.symlinkSync(fs.realpathSync(pnpm), path.join(bin, 'pnpm'));
  } else {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      const candidate = path.join(dir, 'pnpm');
      if (path.isAbsolute(dir) && fs.existsSync(candidate)) {
        fs.symlinkSync(fs.realpathSync(candidate), path.join(bin, 'pnpm'));
        break;
      }
    }
  }
  const retained = new Set(['CI', 'TERM', 'LANG', 'TZ', 'FORCE_COLOR', 'NO_COLOR', 'NODE_ENV', 'PLAYWRIGHT_BROWSERS_PATH', 'CONTEXTDECK_SCREENSHOT_DIR', 'CONTEXTDECK_PACK_RETAIN_DIR']);
  for (const key of Object.keys(process.env)) {
    if (!retained.has(key) && !key.startsWith('VITEST') && !key.startsWith('VITE_')) delete process.env[key];
  }
  Object.assign(process.env, {
    CONTEXTDECK_TEST_ROOT: root, HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'),
    PATH: `${bin}:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });
  for (const [key, subdir] of Object.entries({
    CONTEXTDECK_HOME: '.contextdeck', CODEX_HOME: '.codex', CLAUDE_CONFIG_DIR: '.claude',
    CURSOR_CONFIG_DIR: '.cursor', GROK_CONFIG_DIR: '.grok', XDG_CONFIG_HOME: '.config',
    XDG_CACHE_HOME: '.cache', XDG_DATA_HOME: '.local/share', XDG_STATE_HOME: '.local/state', XDG_RUNTIME_DIR: '.runtime',
  })) process.env[key] = path.join(process.env.HOME, subdir);
  for (const key of ['HOME', 'TMPDIR', 'XDG_RUNTIME_DIR']) fs.mkdirSync(process.env[key], { recursive: true, mode: 0o700 });
}
const guard = path.join(__dirname, 'test-process-guard.cjs');
process.env.NODE_OPTIONS = `--require=${guard}`;
require(guard);
