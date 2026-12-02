import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { V2Store, renderLiveContextMarkdown } from './store.js';
import { synthesizeBoard } from './synthesizer.js';

export async function startV2McpServer(options: {
  store: V2Store;
  cwd?: string;
  optional?: boolean;
}): Promise<void> {
  const cwd = options.cwd ?? process.cwd();
  const attachedSlug = await options.store.findSlugForPath(cwd);

  const server = new McpServer({
    name: 'contextdeck-v2',
    version: '2.0.0-alpha.1',
  });

  if (!attachedSlug && options.optional) {
    // Silent standby mode in unbound checkouts (work-Mac friendly)
    server.tool(
      'board_list',
      'List ContextDeck v2 boards (standby: current checkout is not attached)',
      {},
      async () => ({
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                connected: false,
                cwd,
                boards: await options.store.listBoards(),
                hint: 'Attach this checkout zero-footprint via `cdeck2 add .` or `cdeck2 attach <slug> .`',
              },
              null,
              2,
            ),
          },
        ],
      }),
    );
  } else {
    server.tool('board_list', 'List all ContextDeck v2 project boards', {}, async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              connected: Boolean(attachedSlug),
              activeBoard: attachedSlug,
              boards: await options.store.listBoards(),
            },
            null,
            2,
          ),
        },
      ],
    }));

    server.tool(
      'dossier_get',
      'Read the live 2-page project dossier briefing for the current or specified board',
      { board: z.string().optional(), format: z.enum(['markdown', 'json']).optional() },
      async ({ board, format }) => {
        const slug = board ?? attachedSlug;
        if (!slug) {
          return {
            content: [{ type: 'text', text: 'No board attached to this checkout. Pass `board` or run `cdeck2 add .`.' }],
          };
        }
        const dossier = await options.store.getDossier(slug);
        if (!dossier) {
          return { content: [{ type: 'text', text: `Board "${slug}" not found.` }] };
        }
        return {
          content: [
            {
              type: 'text',
              text: format === 'json' ? JSON.stringify(dossier, null, 2) : renderLiveContextMarkdown(dossier),
            },
          ],
        };
      },
    );

    server.tool(
      'architecture_get',
      'Inspect the interactive architecture layers, nodes, files, and execution flows for a board',
      { board: z.string().optional() },
      async ({ board }) => {
        const slug = board ?? attachedSlug;
        if (!slug) return { content: [{ type: 'text', text: 'No board attached.' }] };
        const dossier = await options.store.getDossier(slug);
        if (!dossier) return { content: [{ type: 'text', text: `Board "${slug}" not found.` }] };
        return {
          content: [{ type: 'text', text: JSON.stringify(dossier.architecture, null, 2) }],
        };
      },
    );

    server.tool(
      'decision_record',
      'Record a durable architectural decision on the board and refresh LIVE_CONTEXT.md',
      {
        board: z.string().optional(),
        title: z.string(),
        choice: z.string(),
        rationale: z.string(),
        tradeoff: z.string().optional(),
        harness: z.enum(['claude-code', 'codex', 'antigravity', 'cursor', 'grok', 'human']).optional(),
      },
      async ({ board, title, choice, rationale, tradeoff, harness }) => {
        const slug = board ?? attachedSlug;
        if (!slug) return { content: [{ type: 'text', text: 'No board attached.' }] };
        const updated = await options.store.recordDecision(slug, {
          title,
          choice,
          rationale,
          tradeoff,
          source: harness ?? 'claude-code',
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: true, board: updated.slug, revision: updated.revision }, null, 2),
            },
          ],
        };
      },
    );

    server.tool(
      'session_checkpoint',
      'Record cross-harness session progress so other agents and the human see what happened',
      {
        board: z.string().optional(),
        sessionId: z.string().optional(),
        harness: z.enum(['claude-code', 'codex', 'antigravity', 'cursor', 'grok']),
        label: z.string(),
        summary: z.string(),
        filesTouched: z.array(z.string()).optional(),
        status: z.enum(['active', 'synced', 'ended']).optional(),
      },
      async ({ board, sessionId, harness, label, summary, filesTouched, status }) => {
        const slug = board ?? attachedSlug;
        if (!slug) return { content: [{ type: 'text', text: 'No board attached.' }] };
        const updated = await options.store.checkpointSession(slug, {
          sessionId,
          harness,
          label,
          summary,
          filesTouched,
          status,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: true, board: updated.slug, revision: updated.revision }, null, 2),
            },
          ],
        };
      },
    );

    server.tool(
      'annotation_list',
      'List open inline notes, Q&A questions, and change requests pinned on the board',
      { board: z.string().optional(), includeResolved: z.boolean().optional() },
      async ({ board, includeResolved }) => {
        const slug = board ?? attachedSlug;
        if (!slug) return { content: [{ type: 'text', text: 'No board attached.' }] };
        const dossier = await options.store.getDossier(slug);
        if (!dossier) return { content: [{ type: 'text', text: `Board "${slug}" not found.` }] };
        const items = includeResolved
          ? dossier.annotations
          : dossier.annotations.filter((a) => a.status !== 'resolved');
        return { content: [{ type: 'text', text: JSON.stringify(items, null, 2) }] };
      },
    );

    server.tool(
      'annotation_resolve',
      'Answer or resolve an inline Q&A / change-request annotation on the board',
      {
        board: z.string().optional(),
        annotationId: z.string(),
        answer: z.string().optional(),
        status: z.enum(['answered', 'resolved']).optional(),
        harness: z.string().optional(),
      },
      async ({ board, annotationId, answer, status, harness }) => {
        const slug = board ?? attachedSlug;
        if (!slug) return { content: [{ type: 'text', text: 'No board attached.' }] };
        const updated = await options.store.updateAnnotation(slug, annotationId, {
          status: status ?? (answer ? 'answered' : 'resolved'),
          ...(answer ? { answer } : {}),
          answeredBy: harness ?? 'mcp-agent',
        });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, board: updated.slug }, null, 2) }] };
      },
    );

    server.tool(
      'sync_trigger',
      'Re-synthesize the board from live git state and recent sessions',
      { board: z.string().optional(), fast: z.boolean().optional() },
      async ({ board, fast }) => {
        const slug = board ?? attachedSlug;
        if (!slug) return { content: [{ type: 'text', text: 'No board attached.' }] };
        const current = await options.store.getDossier(slug);
        if (!current) return { content: [{ type: 'text', text: `Board "${slug}" not found.` }] };
        const updated = await synthesizeBoard(options.store, current.repoPath, {
          slug,
          trigger: 'mcp',
          backend: fast ? 'static' : 'auto',
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { ok: true, board: updated.slug, revision: updated.revision, synthesizer: updated.synthesizer },
                null,
                2,
              ),
            },
          ],
        };
      },
    );
  }

  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await server.close().catch(() => {});
    process.stdin.pause();
    (process.stdin as { unref?: () => void }).unref?.();
  };
  transport.onclose = () => void shutdown();
  process.stdin.once('end', () => void shutdown());
  process.stdin.once('close', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  await server.connect(transport);
}
