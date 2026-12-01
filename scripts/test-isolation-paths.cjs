const path = require('node:path');

// Native runner fixtures exercise the real outside-/tmp policy. Choose the test
// workspace accordingly instead of weakening that production check for CI.
function scratchBase(temp, home) {
  const resolved = path.resolve(temp);
  return resolved === '/tmp' || resolved.startsWith('/tmp/')
    ? path.join(home, '.cache', 'contextdeck-tests')
    : resolved;
}

// Resolve Playwright's existing installation before replacing HOME/XDG paths.
// This retains a browser binary location, never provider configuration.
function browserCache(env, platform, home) {
  if (env.PLAYWRIGHT_BROWSERS_PATH !== undefined) return env.PLAYWRIGHT_BROWSERS_PATH;
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'ms-playwright');
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'ms-playwright');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'ms-playwright');
}

module.exports = { scratchBase, browserCache };
