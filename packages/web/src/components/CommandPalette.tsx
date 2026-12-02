import { useEffect, useMemo, useState } from 'react';
import {
  ClipboardCopy,
  Compass,
  GitBranch,
  GitCommitHorizontal,
  Kanban,
  Moon,
  Network,
  Palette,
  PlayCircle,
  Search,
  Sun,
  Type,
  Upload,
} from 'lucide-react';
import type { BoardConfig, BoardSnapshot } from '../types';
import { FONT_SIZES, THEMES, type FontSizeId, type ThemeId, type ThemeMode } from '../theme';
import type { MediaJumpTarget } from './BoardLens';

interface CommandItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  shortcut?: string;
  icon: 'lens' | 'decision' | 'session' | 'task' | 'media' | 'action';
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  boards: BoardConfig[];
  snapshot: BoardSnapshot | null;
  theme: ThemeMode;
  themeId: ThemeId;
  fontSize?: FontSizeId;
  onSelectBoard: (slug: string) => void;
  onNavigateLens: (lens: string) => void;
  onOpenReference?: (target?: MediaJumpTarget | null) => void;
  onCreateBoard?: () => void;
  onInspectDecision: (decisionId: string) => void;
  onOpenPack: (mode: 'export' | 'import') => void;
  onToggleTheme: () => void;
  onSelectTheme: (id: ThemeId) => void;
  onSelectFontSize?: (id: FontSizeId) => void;
}

export function CommandPalette({
  open,
  onClose,
  boards,
  snapshot,
  theme,
  themeId,
  fontSize = 'standard',
  onSelectBoard,
  onNavigateLens,
  onOpenReference,
  onCreateBoard,
  onInspectDecision,
  onOpenPack,
  onToggleTheme,
  onSelectTheme,
  onSelectFontSize,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery('');
      setCursor(0);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const out: CommandItem[] = [
      { id: 'lens-brief', group: 'Navigate', title: 'Go to Board (Architecture + Depth Brief)', shortcut: '1', icon: 'lens', run: () => onNavigateLens('brief') },
      { id: 'lens-sessions', group: 'Navigate', title: 'Go to Sessions & Auto-Backfill', shortcut: '2', icon: 'lens', run: () => onNavigateLens('sessions') },
      { id: 'lens-reference', group: 'Navigate', title: 'Open Reference Material Sheet', shortcut: '3', icon: 'media', run: () => (onOpenReference ? onOpenReference(null) : onNavigateLens('media')) },
      { id: 'lens-catchup', group: 'Navigate', title: 'Go to Catch up (Capture & Review)', shortcut: '4', icon: 'lens', run: () => onNavigateLens('catchup') },
      { id: 'act-copy', group: 'Actions', title: 'Web Chat Bridge (Copy Context Pack)', icon: 'action', run: () => onOpenPack('export') },
      { id: 'act-paste', group: 'Actions', title: 'Web Chat Bridge (Paste Update)', icon: 'action', run: () => onOpenPack('import') },
      ...(snapshot
        ? [
            {
              id: 'act-export-html',
              group: 'Actions',
              title: 'Export Portable HTML Snapshot',
              subtitle: `${snapshot.config.slug}.html`,
              icon: 'action' as const,
              run: () => {
                const a = document.createElement('a');
                a.href = `/api/boards/${encodeURIComponent(snapshot.config.slug)}/export`;
                a.download = `${snapshot.config.slug}.html`;
                a.click();
              },
            },
          ]
        : []),
      ...(onCreateBoard ? [{ id: 'act-create-board', group: 'Actions', title: 'Create New Board', icon: 'action' as const, run: onCreateBoard }] : []),
      {
        id: 'act-theme',
        group: 'Actions',
        title: theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode',
        icon: 'action',
        run: onToggleTheme,
      },
      { id: 'lens-decisions', group: 'More Views', title: 'Go to Architecture & Decisions', icon: 'lens', run: () => onNavigateLens('decisions') },
      { id: 'lens-tasks', group: 'More Views', title: 'Go to Tasks (Work Board)', icon: 'task', run: () => onNavigateLens('tasks') },
      { id: 'lens-media', group: 'More Views', title: 'Go to Media & Mastery (Full View)', icon: 'media', run: () => onNavigateLens('media') },
    ];

    if (onSelectFontSize) {
      for (const f of FONT_SIZES) {
        out.push({
          id: `font-${f.id}`,
          group: 'Appearance',
          title: `Font Size: ${f.label} (${f.shortLabel})${f.id === fontSize ? ' (active)' : ''}`,
          subtitle: 'Scale UI text size',
          icon: 'action',
          run: () => onSelectFontSize(f.id),
        });
      }
    }

    for (const t of THEMES) {
      out.push({
        id: `theme-${t.id}`,
        group: 'Themes',
        title: `Theme: ${t.name}${t.id === themeId ? ' (active)' : ''}`,
        subtitle: `${t.mode} · ${t.origin}`,
        icon: 'action',
        run: () => onSelectTheme(t.id),
      });
    }

    for (const b of boards) {
      out.push({
        id: `board-${b.slug}`,
        group: 'Boards',
        title: b.title,
        subtitle: `${b.slug} · rev ${b.revision}`,
        icon: 'lens',
        run: () => onSelectBoard(b.slug),
      });
    }

    if (snapshot) {
      for (const d of snapshot.decisions) {
        out.push({
          id: `dec-${d.id}`,
          group: 'Decisions',
          title: `${d.id} · ${d.title}`,
          subtitle: d.status,
          icon: 'decision',
          run: () => onInspectDecision(d.id),
        });
      }
      for (const s of snapshot.sessions) {
        out.push({
          id: `sess-${s.id}`,
          group: 'Sessions',
          title: s.title,
          subtitle: `${s.harness} · ${s.status}`,
          icon: 'session',
          run: () => onNavigateLens('sessions'),
        });
      }
      for (const t of snapshot.tasks) {
        out.push({
          id: `task-${t.id}`,
          group: 'Tasks',
          title: t.title,
          subtitle: `${t.column} · ${t.assignee}`,
          icon: 'task',
          run: () => onNavigateLens('tasks'),
        });
      }
      for (const m of snapshot.media) {
        out.push({
          id: `media-${m.id}`,
          group: 'Reference Material',
          title: m.title,
          subtitle: m.kind === 'doc' ? 'cheat sheet' : m.kind,
          icon: 'media',
          run: () =>
            onOpenReference ? onOpenReference({ kind: 'media', id: m.id }) : onNavigateLens('media'),
        });
      }
      for (const q of snapshot.quizzes) {
        out.push({
          id: `quiz-${q.id}`,
          group: 'Reference Material',
          title: q.title,
          subtitle: `quiz · ${q.questions.length} Qs`,
          icon: 'media',
          run: () =>
            onOpenReference ? onOpenReference({ kind: 'quiz', id: q.id }) : onNavigateLens('media'),
        });
      }
    }
    return out;
  }, [boards, snapshot, theme, themeId, fontSize, onNavigateLens, onOpenReference, onCreateBoard, onOpenPack, onToggleTheme, onSelectTheme, onSelectFontSize, onSelectBoard, onInspectDecision]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 14);
    return items
      .filter(
        (it) =>
          it.title.toLowerCase().includes(q) ||
          (it.subtitle && it.subtitle.toLowerCase().includes(q)) ||
          it.group.toLowerCase().includes(q),
      )
      .slice(0, 14);
  }, [items, query]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCursor((c) => Math.min(filtered.length - 1, c + 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCursor((c) => Math.max(0, c - 1));
      } else if (e.key === 'Enter' && filtered[cursor]) {
        e.preventDefault();
        filtered[cursor].run();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, filtered, cursor, onClose]);

  if (!open) return null;

  const renderIcon = (item: CommandItem) => {
    if (item.id === 'act-copy') return <ClipboardCopy className="w-3.5 h-3.5" />;
    if (item.id === 'act-paste') return <Upload className="w-3.5 h-3.5" />;
    if (item.id === 'act-theme')
      return theme === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />;
    if (item.id.startsWith('font-')) return <Type className="w-3.5 h-3.5" />;
    if (item.id.startsWith('theme-')) return <Palette className="w-3.5 h-3.5" />;
    if (item.icon === 'decision') return <GitCommitHorizontal className="w-3.5 h-3.5" />;
    if (item.icon === 'session') return <GitBranch className="w-3.5 h-3.5" />;
    if (item.icon === 'task') return <Kanban className="w-3.5 h-3.5" />;
    if (item.icon === 'media') return <PlayCircle className="w-3.5 h-3.5" />;
    if (item.id === 'lens-decisions') return <Network className="w-3.5 h-3.5" />;
    return <Compass className="w-3.5 h-3.5" />;
  };

  return (
    <div data-cd-palette="true" className="fixed inset-0 z-[60] flex items-start justify-center pt-[12vh] bg-black/45 p-4" onClick={onClose}>
      <div
        className="cd-card w-full max-w-xl rounded-xl overflow-hidden"
        style={{ boxShadow: 'var(--shadow-modal)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-[var(--border)]">
          <Search className="w-4 h-4 text-[var(--muted)] shrink-0" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to a lens, decision (dec_004), task, video, board, or action..."
            className="flex-1 bg-transparent text-sm text-[var(--ink)] placeholder:text-[var(--muted)] focus:outline-none"
          />
          <kbd className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-2)] text-[var(--muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-96 overflow-y-auto p-2 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--muted)]">No matches found.</div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                onMouseEnter={() => setCursor(idx)}
                onClick={() => {
                  item.run();
                  onClose();
                }}
                className="w-full text-left px-3 py-2 rounded-lg flex items-center justify-between gap-3 transition"
                style={{
                  background: idx === cursor ? 'var(--accent-soft)' : 'transparent',
                  color: idx === cursor ? 'var(--ink)' : 'var(--ink-2)',
                }}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="text-[var(--accent-ink)] shrink-0">{renderIcon(item)}</span>
                  <div className="min-w-0">
                    <div className="text-xs font-medium truncate">{item.title}</div>
                    {item.subtitle && (
                      <div className="text-[10px] font-mono text-[var(--muted)] truncate">
                        {item.group} · {item.subtitle}
                      </div>
                    )}
                  </div>
                </div>
                {item.shortcut ? (
                  <kbd className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-2)] text-[var(--muted)]">
                    {item.shortcut}
                  </kbd>
                ) : (
                  <span className="font-mono text-[10px] text-[var(--muted)] shrink-0">{item.group}</span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
