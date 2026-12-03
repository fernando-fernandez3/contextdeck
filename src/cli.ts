#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { V2Store, slugify } from './store.js';
import { synthesizeBoard, type SynthesizerBackend } from './synthesizer.js';
import { startV2Server } from './server.js';
import { startV2McpServer } from './mcp.js';
import { runV2Hook, installClaudeContextHooks } from './hooks.js';
import { generateBoardExplainerVideo, detectVideoPlugin } from './video-plugin.js';
import { manageV2Daemon, type DaemonAction } from './daemon.js';
import { parsePackUpdate, renderContextPackWithProtocol } from './pack.js';
import type { ExtraRepo } from './schema.js';

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

function parseRepeatedFlag(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] && !args[i + 1]!.startsWith('-')) {
      values.push(args[i + 1]!);
      i++;
    }
  }
  return values;
}

function parseExtraRepos(rawList: string[]): ExtraRepo[] {
  return rawList.map((raw) => {
    // Format: "/path/to/repo" OR "/path/to/repo:sub/dir1,sub/dir2"
    const colonIdx = raw.lastIndexOf(':');
    const hasScopes = colonIdx > 1 && !raw.slice(colonIdx + 1).startsWith('/');
    if (hasScopes) {
      return {
        path: path.resolve(raw.slice(0, colonIdx)),
        scopePaths: raw
          .slice(colonIdx + 1)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
    }
    return { path: path.resolve(raw), scopePaths: [] };
  });
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function readStdinText(maxBytes = 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new Error('Input exceeds 1 MiB limit.');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const store = new V2Store(parseFlag(args, '--home'));

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(`ContextDeck (cdeck) — Living 2-Page Project Dossier

Commands:
  cdeck add <repoPath> [--slug <slug>] [--path <subdir>...] [--extra-repo <path[:sub1,sub2]>...]
            [--base-branch <ref>] [--in-repo] [--fast] [--timeout <sec>] [--backend auto|claude|codex|agy|static]
      Attach & auto-synthesize a repo (or scoped monorepo folder / multi-repo project)
  cdeck sync [slug] [--path <subdir>...] [--extra-repo <path[:sub1,sub2]>...] [--base-branch <ref>]
             [--fast] [--timeout <sec>] [--backend auto|claude|codex|agy|static]
      Re-synthesize a board from live git state & sessions (preserves existing board content on CLI failure)
  cdeck video <slug> [--voice am_michael]
      Generate narrated 1080p motion-graphics architecture explainer (optional local Kokoro plugin)
  cdeck serve [--port 4310] [--open]
      Run the live dossier web UI + zero-footprint git auto-sync watcher in the foreground
  cdeck open [--port 4310]
      Open the running ContextDeck web UI in your browser
  cdeck daemon <install|status|start|stop|restart|uninstall> [--port 4310] [--preserve-env VAR1,VAR2]
      Manage the persistent launchd (macOS) / systemd (Linux) background service
  cdeck board <list|attach|detach> ...
      List boards or zero-footprint attach/detach a single checkout without touching shared repo files
  cdeck pack <print|apply> [file|-] [--board <slug>] [--replace-lists]
      Print a Context Pack or apply strict JSON / fenced-JSON Markdown updates (merges lists by default)
  cdeck mcp [--optional]
      Run stdio MCP server (--optional enters quiet standby in unbound checkouts)
  cdeck hooks install [--context-only] [--uninstall]
      Install read-only context-injection hooks for Claude Code (zero prompt capture)
  cdeck hook <harness> <event>
      Internal hook entrypoint called by agent harnesses`);
    return;
  }

  if (cmd === 'hook') {
    const harness = args[1] ?? 'claude-code';
    const event = args[2] ?? 'SessionStart';
    await runV2Hook(store, harness, event, process.cwd());
    return;
  }

  if (cmd === 'hooks') {
    if (args[1] === 'install') {
      const file = await installClaudeContextHooks({
        contextOnly: hasFlag(args, '--context-only') || !hasFlag(args, '--full'),
        uninstall: hasFlag(args, '--uninstall'),
      });
      console.log(`Updated Claude Code hooks: ${file}`);
      return;
    }
    throw new Error('Usage: cdeck hooks install [--context-only] [--uninstall]');
  }

  if (cmd === 'mcp') {
    await startV2McpServer({
      store,
      cwd: process.cwd(),
      optional: hasFlag(args, '--optional'),
    });
    return;
  }

  if (cmd === 'list') {
    console.log(JSON.stringify(await store.listBoards(), null, 2));
    return;
  }

  if (cmd === 'board') {
    const sub = args[1];
    if (!sub || sub === '--help' || sub === '-h') {
      console.log(`Usage:
  cdeck board list
  cdeck board attach <slug> [repoPath]
  cdeck board detach [repoPath]`);
      return;
    }
    if (sub === 'list') {
      console.log(JSON.stringify(await store.listBoards(), null, 2));
      return;
    }
    if (sub === 'attach') {
      const slug = args[2];
      const target = args[3] && !args[3].startsWith('-') ? args[3] : process.cwd();
      if (!slug || slug === '--help' || slug === '-h') {
        console.log('Usage: cdeck board attach <slug> [repoPath]');
        return;
      }
      const binding = await store.bindRepo(target, slug);
      console.log(`Attached ${binding.repoPath} -> board "${binding.slug}" (zero-footprint)`);
      return;
    }
    if (sub === 'detach') {
      const target = args[2] && !args[2].startsWith('-') ? args[2] : process.cwd();
      if (args[2] === '--help' || args[2] === '-h') {
        console.log('Usage: cdeck board detach [repoPath]');
        return;
      }
      const removed = await store.unbindRepo(target);
      console.log(removed ? `Detached ${path.resolve(target)}` : `No binding found for ${path.resolve(target)}`);
      return;
    }
    throw new Error(`Unknown board subcommand "${sub}".`);
  }

  if (cmd === 'attach') {
    const slug = args[1];
    const target = args[2] && !args[2].startsWith('-') ? args[2] : process.cwd();
    if (!slug) throw new Error('Usage: cdeck attach <slug> [repoPath]');
    const binding = await store.bindRepo(target, slug);
    console.log(`Attached ${binding.repoPath} -> board "${binding.slug}" (zero-footprint)`);
    return;
  }

  if (cmd === 'detach') {
    const target = args[1] && !args[1].startsWith('-') ? args[1] : process.cwd();
    const removed = await store.unbindRepo(target);
    console.log(removed ? `Detached ${path.resolve(target)}` : `No binding found for ${path.resolve(target)}`);
    return;
  }

  if (cmd === 'pack') {
    const sub = args[1];
    if (!sub || sub === '--help' || sub === '-h') {
      console.log(`Usage:
  cdeck pack print [--board <slug>] [--no-protocol]
  cdeck pack apply [file|-] [--board <slug>] [--replace-lists]`);
      return;
    }
    const explicitBoard = parseFlag(args, '--board') ?? parseFlag(args, '-b');
    const slug = explicitBoard ?? (await store.findSlugForPath(process.cwd()));
    if (!slug) throw new Error('Specify --board <slug> or run inside an attached repository.');

    if (sub === 'print') {
      const dossier = await store.getDossier(slug);
      if (!dossier) throw new Error(`Board "${slug}" not found.`);
      console.log(renderContextPackWithProtocol(dossier, !hasFlag(args, '--no-protocol')));
      return;
    }
    if (sub === 'apply') {
      const fileArg = args[2] && !args[2].startsWith('-') ? args[2] : undefined;
      const raw =
        !fileArg || fileArg === '-'
          ? await readStdinText()
          : await fs.readFile(path.resolve(fileArg), 'utf8');
      const payload = parsePackUpdate(raw);
      if (hasFlag(args, '--replace-lists')) payload.listMode = 'replace';
      const updated = await store.applyPackUpdate(slug, payload);
      console.log(JSON.stringify({ ok: true, board: updated.slug, revision: updated.revision }, null, 2));
      return;
    }
    throw new Error(`Unknown pack subcommand "${sub}".`);
  }

  if (cmd === 'daemon') {
    const action = args[1] as DaemonAction | undefined;
    const valid: DaemonAction[] = ['install', 'status', 'start', 'stop', 'restart', 'uninstall'];
    if (!action || !valid.includes(action)) {
      console.log('Usage: cdeck daemon <install|status|start|stop|restart|uninstall> [--port 4310] [--preserve-env VAR1,VAR2]');
      return;
    }
    const port = Number(parseFlag(args, '--port') ?? 4310);
    const preserveRaw = parseFlag(args, '--preserve-env');
    const preserveEnv = preserveRaw
      ? preserveRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const result = await manageV2Daemon(action, {
      homeDir: parseFlag(args, '--home'),
      port,
      preserveEnv,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === 'open') {
    const port = Number(parseFlag(args, '--port') ?? 4310);
    const url = `http://127.0.0.1:${port}`;
    if (process.platform === 'darwin') {
      execFile('open', [url]);
    } else if (process.platform === 'linux') {
      execFile('xdg-open', [url]);
    }
    console.log(url);
    return;
  }

  if (cmd === 'add') {
    const target = args[1] && !args[1].startsWith('-') ? args[1] : process.cwd();
    const slug = parseFlag(args, '--slug') ?? slugify(path.basename(path.resolve(target)));
    const backend = (hasFlag(args, '--fast') ? 'static' : parseFlag(args, '--backend') ?? 'auto') as SynthesizerBackend;
    const storageMode = hasFlag(args, '--in-repo') ? 'in-repo' : 'zero-footprint';
    const scopePaths = parseRepeatedFlag(args, '--path');
    const extraRepos = parseExtraRepos(parseRepeatedFlag(args, '--extra-repo'));
    const baseBranch = parseFlag(args, '--base-branch');
    const timeoutSec = Number(parseFlag(args, '--timeout'));
    const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : undefined;

    console.log(
      `Synthesizing board "${slug}" from ${path.resolve(target)} (backend=${backend}, storage=${storageMode}${scopePaths.length ? `, paths=${scopePaths.join(',')}` : ''}${extraRepos.length ? `, extraRepos=${extraRepos.length}` : ''})...`,
    );
    const dossier = await synthesizeBoard(store, target, {
      slug,
      backend,
      trigger: 'init',
      storageMode,
      scopePaths,
      extraRepos,
      baseBranch,
      timeoutMs,
    });
    console.log(
      `Ready: ${dossier.title} (slug=${dossier.slug}, rev=${dossier.revision}, nodes=${dossier.architecture.nodes.length}, synthesizer=${dossier.synthesizer}, storage=${dossier.storageMode})`,
    );
    if (dossier.lastSyncError) {
      console.warn(`Warning: ${dossier.lastSyncError}`);
    }
    return;
  }

  if (cmd === 'sync') {
    const explicitSlug = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
    const slug = explicitSlug ?? (await store.findSlugForPath(process.cwd()));
    if (!slug) throw new Error('Pass a board slug or run inside an attached repository.');
    const existing = await store.getDossier(slug);
    if (!existing) throw new Error(`Board "${slug}" not found.`);
    const backend = (hasFlag(args, '--fast') ? 'static' : parseFlag(args, '--backend') ?? 'auto') as SynthesizerBackend;
    const scopePaths = parseRepeatedFlag(args, '--path');
    const extraRepos = parseExtraRepos(parseRepeatedFlag(args, '--extra-repo'));
    const baseBranch = parseFlag(args, '--base-branch');
    const timeoutSec = Number(parseFlag(args, '--timeout'));
    const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : undefined;

    console.log(`Syncing "${slug}" from ${existing.repoPath} (backend=${backend})...`);
    const updated = await synthesizeBoard(store, existing.repoPath, {
      slug,
      backend,
      trigger: 'manual',
      scopePaths,
      extraRepos,
      baseBranch,
      timeoutMs,
    });
    console.log(`Synced: ${updated.title} -> rev ${updated.revision} (${updated.synthesizer})`);
    if (updated.lastSyncError) {
      console.warn(`Warning: ${updated.lastSyncError}`);
    }
    return;
  }

  if (cmd === 'video') {
    const slug = args[1];
    if (!slug) throw new Error('Usage: cdeck video <slug> [--voice am_michael]');
    const caps = detectVideoPlugin();
    if (!caps.available) throw new Error(caps.reason ?? 'Kokoro video plugin not available.');
    console.log(`Rendering 1080p Kokoro motion-graphics explainer for "${slug}"...`);
    const video = await generateBoardExplainerVideo(store, slug, {
      voice: parseFlag(args, '--voice') ?? 'am_michael',
    });
    console.log(`Video ready: ${video.fileName} (${video.durationSec}s, ${video.chapters.length} chapters)`);
    return;
  }

  if (cmd === 'serve') {
    const port = Number(parseFlag(args, '--port') ?? 4310);
    const { port: boundPort } = await startV2Server({ store, port, watch: true });
    const url = `http://127.0.0.1:${boundPort}`;
    console.log(`ContextDeck running at ${url} (watching attached git repos for auto-sync)`);
    if (hasFlag(args, '--open') && process.platform === 'darwin') {
      execFile('open', [url]);
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run \`cdeck --help\`.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
