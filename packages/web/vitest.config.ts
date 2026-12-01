import { createRequire } from 'node:module';
createRequire(import.meta.url)('../../scripts/test-isolation.cjs');
import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config.js';

export default mergeConfig(viteConfig, defineConfig({ test: { maxWorkers: 2 } }));
