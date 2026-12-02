import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { V2Store, atomicWriteFile, renderLiveContextMarkdown } from './store.js';

/**
 * Fast, silent cross-harness hook handler:
 * - On SessionStart: if cwd is attached to a v2 board, prints LIVE_CONTEXT.md to stdout
 *   so Claude Code / Codex / Cursor immediately gets durable cross-harness context.
 *   In unbound checkouts: exits 0 silently with zero output (work-Mac safe).
 * - On SessionEnd (optional): records a lightweight session heartbeat without reading prompts.
 */
export async function runV2Hook(
  store: V2Store,
  harness: string,
  event: string,
  cwd: string = process.cwd(),
): Promise<void> {
  const slug = await store.findSlugForPath(cwd);
  if (!slug) return; // Silent no-op in unattached checkouts

  const dossier = await store.getDossier(slug);
  if (!dossier) return;

  if (event === 'SessionStart' || event === 'sessionStart') {
    const briefing = renderLiveContextMarkdown(dossier);
    if (harness === 'claude-code') {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: briefing,
          },
        }) + '\n',
      );
    } else {
      process.stdout.write(briefing);
    }
    return;
  }

  if (event === 'SessionEnd' || event === 'sessionEnd') {
    const validHarness = (['claude-code', 'codex', 'antigravity', 'cursor', 'grok'] as const).includes(harness as any)
      ? (harness as 'claude-code' | 'codex' | 'antigravity' | 'cursor' | 'grok')
      : 'claude-code';
    await store.checkpointSession(slug, {
      harness: validHarness,
      label: `${validHarness} session`,
      summary: `Completed ${validHarness} session on branch ${dossier.branch}.`,
      status: 'ended',
    });
  }
}

/**
 * Installs read-only context-injection hooks into ~/.claude/settings.json without touching any repo files.
 */
export async function installClaudeContextHooks(options: { contextOnly?: boolean; uninstall?: boolean } = {}): Promise<string> {
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  const file = path.join(configDir, 'settings.json');
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  const marker = 'cdeck2-v2-hook';

  const raw = await fs.readFile(file, 'utf8').catch(() => '{}');
  const data = JSON.parse(raw) as Record<string, any>;
  data.hooks ??= {};

  const events = options.contextOnly ? ['SessionStart'] : ['SessionStart', 'SessionEnd'];
  for (const ev of ['SessionStart', 'SessionEnd']) {
    const existing: any[] = Array.isArray(data.hooks[ev]) ? data.hooks[ev] : [];
    const filtered = existing.filter((entry) => !JSON.stringify(entry).includes(marker));
    if (!options.uninstall && events.includes(ev)) {
      const cmd = `'${process.execPath}' '${cli}' hook claude-code ${ev} # ${marker}`;
      filtered.push({ hooks: [{ type: 'command', command: cmd, timeout: 3 }] });
    }
    if (filtered.length > 0) data.hooks[ev] = filtered;
    else delete data.hooks[ev];
  }

  await atomicWriteFile(file, JSON.stringify(data, null, 2) + '\n', 0o600);
  return file;
}
