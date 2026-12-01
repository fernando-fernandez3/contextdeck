import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
const { scratchBase, browserCache } = createRequire(import.meta.url)('../../../scripts/test-isolation-paths.cjs');

it('keeps native fixture roots outside system /tmp without weakening production policy', () => {
  expect(scratchBase('/tmp', '/home/fixture')).toBe('/home/fixture/.cache/contextdeck-tests');
  expect(scratchBase('/tmp/job', '/home/fixture')).toBe('/home/fixture/.cache/contextdeck-tests');
  expect(scratchBase('/home/runner/work/_temp', '/home/fixture')).toBe('/home/runner/work/_temp');
  expect(scratchBase('/tmp-other', '/home/fixture')).toBe('/tmp-other');
});
it('retains explicit browser installations including hermetic mode', () => {
  expect(browserCache({ PLAYWRIGHT_BROWSERS_PATH: '/fixture/browsers' }, 'linux', '/home/fixture')).toBe('/fixture/browsers');
  expect(browserCache({ PLAYWRIGHT_BROWSERS_PATH: '0' }, 'linux', '/home/fixture')).toBe('0');
});
it('resolves Linux browser cache before HOME and XDG isolation', () => {
  expect(browserCache({}, 'linux', '/home/fixture')).toBe('/home/fixture/.cache/ms-playwright');
  expect(browserCache({ XDG_CACHE_HOME: '/fixture/cache' }, 'linux', '/home/fixture')).toBe('/fixture/cache/ms-playwright');
});
it('resolves native macOS and Windows browser caches', () => {
  expect(browserCache({}, 'darwin', '/Users/fixture')).toBe('/Users/fixture/Library/Caches/ms-playwright');
  expect(browserCache({ LOCALAPPDATA: 'C:\\fixture\\Local' }, 'win32', 'C:\\fixture')).toBe('C:\\fixture\\Local\\ms-playwright');
});
