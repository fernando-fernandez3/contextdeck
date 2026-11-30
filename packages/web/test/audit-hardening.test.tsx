// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../src/api';
import { BoardLens } from '../src/components/BoardLens';
import { AnnotatorLayer } from '../src/components/AnnotatorLayer';
import { SessionsLens } from '../src/components/SessionsLens';
import { buildSessionDelta } from '../src/utils/delta';
import type { BoardSnapshot } from '../src/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    config: {
      slug: 'board-a',
      title: 'Board A',
      description: 'Test board',
      revision: 10,
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
      lenses: [],
      ...(overrides.config ?? {}),
    },
    brief: overrides.brief ?? '# Brief v10\nInitial content.',
    briefDepth: overrides.briefDepth ?? [],
    sessions: overrides.sessions ?? [],
    decisions: overrides.decisions ?? [],
    tasks: overrides.tasks ?? [],
    diagrams: overrides.diagrams ?? [],
    media: overrides.media ?? [],
    quizzes: overrides.quizzes ?? [],
    annotations: overrides.annotations ?? [],
    backfillJobs: overrides.backfillJobs ?? [],
    jobs: overrides.jobs ?? [],
    events: overrides.events ?? [],
    drift: overrides.drift ?? { staleArtifacts: [], driftedSessions: [] },
  };
}

describe('Web UI P1 & P2 Audit Hardening', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('P1 #6: BoardLens captures baseRevision on edit entry, submits it even after SSE refresh, and preserves draft on 409 conflict', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const updateBriefSpy = vi
      .spyOn(api, 'updateBrief')
      .mockRejectedValueOnce(
        new ApiError('Brief conflict', 409, 'CONFLICT', {
          currentRevision: 11,
          currentBrief: '# Brief v11\nBob saved this concurrently.',
        }),
      );

    const snap10 = makeSnapshot({ config: { slug: 'board-a', title: 'Board A', description: '', revision: 10, createdAt: '2026-11-29T00:00:00.000Z', updatedAt: '2026-11-29T00:00:00.000Z', lenses: [] } });
    const renderLens = async (snap: BoardSnapshot) => {
      await act(async () => {
        root!.render(
          <BoardLens
            snapshot={snap}
            theme="dark"
            themeId="obsidian"
            globalDepth={3}
            onChangeGlobalDepth={() => {}}
            onRefresh={() => {}}
            onInspectDecision={() => {}}
            onOpenReference={() => {}}
            onOpenNote={() => {}}
          />,
        );
      });
    };

    await renderLens(snap10);

    // Click Edit at r10
    const editBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit'),
    );
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn!.click();
    });

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    expect(container.textContent).toContain('Editing from base revision r10');

    // Simulate Alice typing a draft
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '# Brief Alice Draft\nMy local edits');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Simulate SSE updating snapshot to r11 while Alice is still editing
    const snap11 = makeSnapshot({
      config: { slug: 'board-a', title: 'Board A', description: '', revision: 11, createdAt: '2026-11-29T00:00:00.000Z', updatedAt: '2026-11-29T00:01:00.000Z', lenses: [] },
      brief: '# Brief v11\nBob saved this concurrently.',
    });
    await renderLens(snap11);

    // Click Save -> MUST submit captured baseRevision 10 (NOT 11!)
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Save',
    );
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });

    expect(updateBriefSpy).toHaveBeenCalledWith('board-a', '# Brief Alice Draft\nMy local edits', 10);

    // On 409, editor stays open, Alice's draft is preserved, and Bob's r11 brief is shown for reconciliation
    const textareaAfter = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textareaAfter).toBeTruthy();
    expect(textareaAfter.value).toBe('# Brief Alice Draft\nMy local edits');
    expect(container.textContent).toContain('Concurrent Brief Edit Detected (server is at r11)');
    expect(container.textContent).toContain('Bob saved this concurrently.');
  });

  it('P1 #9, P2 #20, P2 #21: AnnotatorLayer uses honest board-note disclosure, clamps within 390px viewport on pointer drag, and resets draft on board switch', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // Mock 390px mobile viewport & elementsFromPoint
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    (document as unknown as { elementsFromPoint: (x: number, y: number) => Element[] }).elementsFromPoint =
      () => [];

    const onExitRegionMode = vi.fn();

    const renderAnnotator = async (slug: string, regionMode: boolean) => {
      await act(async () => {
        root!.render(
          <AnnotatorLayer
            boardSlug={slug}
            activeLens="brief"
            regionMode={regionMode}
            runners={null}
            onExitRegionMode={onExitRegionMode}
            onSubmitted={() => {}}
          />,
        );
      });
    };

    await renderAnnotator('board-a', true);

    const overlay = container.querySelector('[data-testid="region-annotator-overlay"]') as HTMLDivElement;
    expect(overlay).toBeTruthy();

    // Pointer-based touch drag on 390px phone
    await act(async () => {
      overlay.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 40, clientY: 120, bubbles: true }),
      );
    });
    // PointerEvent in jsdom may not set isPrimary=true via MouseEvent; dispatch custom PointerEvent-like
    const makePtr = (type: string, x: number, y: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as Record<string, unknown>;
      ev.clientX = x;
      ev.clientY = y;
      ev.pointerId = 1;
      ev.isPrimary = true;
      return ev as unknown as Event;
    };
    await act(async () => {
      overlay.dispatchEvent(makePtr('pointerdown', 40, 120));
      overlay.dispatchEvent(makePtr('pointermove', 340, 260));
      overlay.dispatchEvent(makePtr('pointerup', 340, 260));
    });

    await renderAnnotator('board-a', false);

    const composer = container.querySelector('[data-testid="annotator-composer"]') as HTMLDivElement;
    expect(composer).toBeTruthy();
    const leftPx = parseFloat(composer.style.left);
    const widthPx = parseFloat(composer.style.width);
    expect(leftPx).toBeGreaterThanOrEqual(8);
    expect(leftPx + widthPx).toBeLessThanOrEqual(390);

    // Switch to Note tab and verify honest disclosure (P1 #9 — no "Private note")
    const noteTab = Array.from(composer.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Note',
    );
    expect(noteTab).toBeTruthy();
    await act(async () => {
      noteTab!.click();
    });
    expect(composer.textContent).toContain('Board note (no dispatch)');
    expect(composer.textContent).toContain('visible to agents/MCP');
    expect(composer.textContent).not.toContain('Private note');

    // P2 #20: Switching boardSlug resets the open draft completely
    await renderAnnotator('board-b', false);
    expect(container.querySelector('[data-testid="annotator-composer"]')).toBeNull();
  });

  it('P1 #8: buildSessionDelta acknowledges only the highest revision included when missed events exceed cap', () => {
    const events = Array.from({ length: 25 }, (_, i) => ({
      id: `evt_${i + 1}`,
      revision: i + 2,
      timestamp: '2026-11-29T00:00:00.000Z',
      actor: { type: 'human' as const, label: 'web-ui' },
      kind: 'decision.created',
      summary: `Event ${i + 1}`,
    }));
    const snap = makeSnapshot({
      config: {
        slug: 'board-a',
        title: 'Board A',
        description: '',
        revision: 26,
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
        lenses: [],
      },
      events,
    });
    const delta = buildSessionDelta(
      snap,
      {
        id: 'sess_1',
        title: 'Web Chat',
        harness: 'web-chat',
        parentSessionId: null,
        relatedSessionIds: [],
        status: 'active',
        summary: '',
        focusFiles: [],
        lastSyncedRevision: 1,
        lastActiveAt: '2026-11-29T00:00:00.000Z',
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
      20,
    );
    expect(delta.includedCount).toBe(20);
    expect(delta.omittedCount).toBe(5);
    expect(delta.ackRevision).toBe(21); // rev 2..21 included; 22..26 NOT skipped!
    expect(delta.markdown).toContain('Event 1');
    expect(delta.markdown).not.toContain('Event 25');
  });

  it('Round 2 P1 #5: SessionsLens fetches full event history (?events=all) before computing clipboard delta and ackRevision on >200-event boards', async () => {
    if (typeof globalThis.ResizeObserver === 'undefined') {
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const allEvents = Array.from({ length: 205 }, (_, i) => ({
      id: `evt_${i + 1}`,
      revision: i + 1,
      timestamp: '2026-11-29T00:00:00.000Z',
      actor: { type: 'human' as const, label: 'web-ui' },
      kind: 'decision.created',
      summary: `History Event ${i + 1}`,
    }));
    const session = {
      id: 'sess_behind',
      title: 'Behind Session',
      harness: 'web-chat',
      parentSessionId: null,
      relatedSessionIds: [],
      status: 'active' as const,
      summary: '',
      focusFiles: [],
      lastSyncedRevision: 0,
      lastActiveAt: '2026-11-29T00:00:00.000Z',
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    };
    const truncatedSnap = makeSnapshot({
      config: {
        slug: 'board-big',
        title: 'Big Board',
        description: '',
        revision: 205,
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
        lenses: [],
      },
      sessions: [session],
      events: allEvents.slice(-200), // Normal GET /api/boards/:slug only has r6..r205!
      drift: {
        staleArtifacts: [],
        driftedSessions: [{ sessionId: 'sess_behind', lastSyncedRevision: 0, currentRevision: 205, missedEvents: 205 }],
      },
    });
    const fullSnap = makeSnapshot({
      ...truncatedSnap,
      events: allEvents, // Full ?events=all has r1..r205!
    });

    const getBoardSpy = vi.spyOn(api, 'getBoard').mockResolvedValueOnce(fullSnap);
    const syncSpy = vi.spyOn(api, 'syncSession').mockResolvedValueOnce({} as never);
    let copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: vi.fn(async (txt: string) => {
          copiedText = txt;
        }),
      },
      configurable: true,
    });

    await act(async () => {
      root!.render(
        <SessionsLens
          snapshot={truncatedSnap}
          theme="dark"
          runners={null}
          onRefresh={() => {}}
        />,
      );
    });

    const copyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy Delta'),
    );
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn!.click();
    });

    expect(getBoardSpy).toHaveBeenCalledWith('board-big', { allEvents: true });
    expect(copiedText).toContain('History Event 1');
    expect(copiedText).toContain('History Event 100');
    expect(copiedText).not.toContain('History Event 101');
    expect(syncSpy).toHaveBeenCalledWith('board-big', 'sess_behind', 100);
  });

  it('P1 #5: buildSessionDelta and SessionsLens refuse to advance cursor when event history is missing or incomplete', async () => {
    if (typeof globalThis.ResizeObserver === 'undefined') {
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const session = {
      id: 'sess_gap',
      title: 'Gap Session',
      harness: 'web-chat',
      parentSessionId: null,
      relatedSessionIds: [],
      status: 'active' as const,
      summary: '',
      focusFiles: [],
      lastSyncedRevision: 1,
      lastActiveAt: '2026-11-29T00:00:00.000Z',
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    };
    const gappedSnap = makeSnapshot({
      config: {
        slug: 'board-gap',
        title: 'Gap Board',
        description: '',
        revision: 5,
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
        lenses: [],
      },
      sessions: [session],
      events: [
        {
          id: 'evt_2',
          revision: 2,
          timestamp: '2026-11-29T00:00:00.000Z',
          actor: { type: 'human', label: 'web-ui' },
          kind: 'decision.created',
          summary: 'Event 2',
        },
        // Missing revisions 3 & 4!
        {
          id: 'evt_5',
          revision: 5,
          timestamp: '2026-11-29T00:00:00.000Z',
          actor: { type: 'human', label: 'web-ui' },
          kind: 'decision.created',
          summary: 'Event 5',
        },
      ],
    });

    const delta = buildSessionDelta(gappedSnap, session);
    expect(delta.historyIncomplete).toBe(true);
    expect(delta.missingRevisions).toEqual([3, 4]);
    expect(delta.ackRevision).toBe(1);

    vi.spyOn(api, 'getBoard').mockResolvedValueOnce(gappedSnap);
    const syncSpy = vi.spyOn(api, 'syncSession');
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => {}) },
      configurable: true,
    });

    await act(async () => {
      root!.render(
        <SessionsLens
          snapshot={gappedSnap}
          theme="dark"
          runners={null}
          onRefresh={() => {}}
        />,
      );
    });

    const copyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy Delta'),
    );
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn!.click();
    });

    expect(syncSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Incomplete event history');
  });

  it('P2 #6: BoardLens preserves dirty Mermaid draft across SSE refreshes, sends expectedVersion on save, and preserves draft on 409 conflict', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const upsertSpy = vi
      .spyOn(api, 'upsertDiagram')
      .mockRejectedValueOnce(
        new ApiError('Diagram conflict', 409, 'CONFLICT', {
          artifactId: 'diag_1',
          expectedVersion: 1,
          currentVersion: 2,
        }),
      );

    const baseDiag = {
      id: 'diag_1',
      title: 'System Arch',
      kind: 'mermaid' as const,
      content: 'graph TD\n  A --> B',
      description: 'Core arch',
      basedOnDecisions: [],
      version: 1,
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
    };
    const snapV1 = makeSnapshot({ diagrams: [baseDiag] });
    const renderLens = async (snap: BoardSnapshot) => {
      await act(async () => {
        root!.render(
          <BoardLens
            snapshot={snap}
            theme="dark"
            themeId="obsidian"
            globalDepth={3}
            onChangeGlobalDepth={() => {}}
            onRefresh={() => {}}
            onInspectDecision={() => {}}
            onOpenReference={() => {}}
            onOpenNote={() => {}}
          />,
        );
      });
    };

    await renderLens(snapV1);
    const diagTextarea = container.querySelector(
      'textarea[aria-label="Mermaid Diagram Source"]',
    ) as HTMLTextAreaElement;
    expect(diagTextarea).toBeTruthy();

    // User edits Mermaid source locally
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(diagTextarea, 'graph TD\n  A --> LocalDraft');
      diagTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // SSE pushes v2 from another writer while user has a dirty draft
    const snapV2 = makeSnapshot({
      diagrams: [
        {
          ...baseDiag,
          content: 'graph TD\n  A --> RemoteV2',
          version: 2,
          updatedAt: '2026-11-29T00:02:00.000Z',
        },
      ],
    });
    await renderLens(snapV2);

    // Dirty draft MUST NOT be clobbered by SSE refresh!
    const diagTextareaAfterSse = container.querySelector(
      'textarea[aria-label="Mermaid Diagram Source"]',
    ) as HTMLTextAreaElement;
    expect(diagTextareaAfterSse.value).toBe('graph TD\n  A --> LocalDraft');

    // Clicking Save MUST submit expectedVersion: 1 (captured on edit entry)
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Save',
    );
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });

    expect(upsertSpy).toHaveBeenCalledWith(
      'board-a',
      expect.objectContaining({
        id: 'diag_1',
        content: 'graph TD\n  A --> LocalDraft',
        expectedVersion: 1,
      }),
    );
    expect(diagTextareaAfterSse.value).toBe('graph TD\n  A --> LocalDraft');
    expect(container.textContent).toContain('Concurrent Diagram Edit Detected (server is at v2)');
  });

  it('Review Round 10: BoardLens 409 Reload loads server currentContent even before SSE arrives', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onRefresh = vi.fn();
    vi.spyOn(api, 'upsertDiagram').mockRejectedValueOnce(
      new ApiError('Diagram conflict', 409, 'CONFLICT', {
        artifactId: 'diag_1',
        expectedVersion: 1,
        currentVersion: 2,
        currentContent: 'graph TD\n  A --> ServerV2From409',
      }),
    );

    const snapV1 = makeSnapshot({
      diagrams: [
        {
          id: 'diag_1',
          title: 'System Arch',
          kind: 'mermaid',
          content: 'graph TD\n  A --> StaleV1',
          description: 'Core arch',
          basedOnDecisions: [],
          version: 1,
          createdAt: '2026-11-29T00:00:00.000Z',
          updatedAt: '2026-11-29T00:00:00.000Z',
        },
      ],
    });

    await act(async () => {
      root!.render(
        <BoardLens
          snapshot={snapV1}
          theme="dark"
          themeId="obsidian"
          globalDepth={3}
          onChangeGlobalDepth={() => {}}
          onRefresh={onRefresh}
          onInspectDecision={() => {}}
          onOpenReference={() => {}}
          onOpenNote={() => {}}
        />,
      );
    });

    const diagTextarea = container.querySelector(
      'textarea[aria-label="Mermaid Diagram Source"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(diagTextarea, 'graph TD\n  A --> LocalEdit');
      diagTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    );
    await act(async () => {
      saveBtn!.click();
    });

    expect(onRefresh).toHaveBeenCalledTimes(1);
    const reloadBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reload v2'),
    );
    expect(reloadBtn).toBeTruthy();
    await act(async () => {
      reloadBtn!.click();
    });
    expect(diagTextarea.value).toBe('graph TD\n  A --> ServerV2From409');
  });

  it.each([true, false])('IR-02: preserves a deleted dirty draft, copy failures and discard (remaining=%s)', async (remaining) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const upsert = vi.spyOn(api, 'upsertDiagram').mockResolvedValue(undefined as never);
    const clipboard = vi.fn().mockRejectedValueOnce(new Error('Clipboard permission denied'));
    const oldClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboard } });
    const a = { id: 'diag_a', title: 'A', kind: 'mermaid' as const, content: 'graph TD\n A-->B', description: '', basedOnDecisions: [], version: 1, createdAt: '', updatedAt: '' };
    const b = { ...a, id: 'diag_b', title: 'B', content: 'graph TD\n C-->D', version: 7 };
    const draft = 'graph TD\n A-->UNSAVED_WORK';
    const render = async (diagrams: BoardSnapshot['diagrams']) => act(async () => {
      root!.render(<BoardLens snapshot={makeSnapshot({ diagrams })} theme="dark" themeId="obsidian" globalDepth={3} onChangeGlobalDepth={() => {}} onRefresh={() => {}} onInspectDecision={() => {}} onOpenReference={() => {}} onOpenNote={() => {}} />);
    });
    const input = () => container!.querySelector('textarea[aria-label="Mermaid Diagram Source"]') as HTMLTextAreaElement | null;
    const button = (text: string) => Array.from(container!.querySelectorAll('button')).find(b => b.textContent?.trim() === text)!;
    try {
      await render(remaining ? [a, b] : [a]);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), draft);
        input()!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await render(remaining ? [b] : []);
      expect(input()?.value).toBe(draft);
      expect(container.textContent).toContain('This diagram was deleted while you were editing. Your draft is preserved.');
      expect(button('Save').disabled).toBe(true);
      await act(async () => button('Save').click());
      expect(upsert).not.toHaveBeenCalled();
      await act(async () => button('Copy draft').click());
      expect(clipboard).toHaveBeenLastCalledWith(draft);
      expect(container.textContent).toContain('Clipboard permission denied');
      expect(input()?.value).toBe(draft);
      expect(container.textContent).not.toMatch(/copied/i);
      let resolveCopy!: () => void;
      clipboard.mockImplementationOnce(() => new Promise<void>(resolve => { resolveCopy = resolve; }));
      await act(async () => button('Copy draft').click());
      expect(input()?.value).toBe(draft);
      expect(container.textContent).not.toMatch(/copied/i);
      await act(async () => resolveCopy());
      expect(input()?.value).toBe(draft);
      expect(container.textContent).not.toContain('Clipboard permission denied');
      // Reappearance proves the retained draft is still bound to A and its original version.
      await render([{ ...a, version: 2, content: 'remote' }, b]);
      expect(input()?.value).toBe(draft);
      await act(async () => button('Save').click());
      expect(upsert).toHaveBeenLastCalledWith('board-a', expect.objectContaining({ id: a.id, content: draft, expectedVersion: 1 }));
      // Make it dirty again, delete, then explicitly discard.
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), draft + '2');
        input()!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await render(remaining ? [b] : []);
      await act(async () => button('Discard draft').click());
      expect(container.textContent).not.toContain('This diagram was deleted');
      expect(input()?.value ?? '').toBe(remaining ? b.content : '');
      expect(upsert).toHaveBeenCalledTimes(1);
    } finally {
      if (oldClipboard) Object.defineProperty(navigator, 'clipboard', oldClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('IR-02: deliberate diagram selection still replaces the editor draft', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const a = { id: 'diag_a', title: 'A', kind: 'mermaid' as const, content: 'graph TD\n A-->B', description: '', basedOnDecisions: [], version: 1, createdAt: '', updatedAt: '' };
    const b = { ...a, id: 'diag_b', title: 'B', content: 'graph TD\n C-->D' };
    await act(async () => root!.render(<BoardLens snapshot={makeSnapshot({ diagrams: [a, b] })} theme="dark" themeId="obsidian" globalDepth={3} onChangeGlobalDepth={() => {}} onRefresh={() => {}} onInspectDecision={() => {}} onOpenReference={() => {}} onOpenNote={() => {}} />));
    const input = container.querySelector('textarea[aria-label="Mermaid Diagram Source"]') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'dirty');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      const select = container!.querySelector('select[aria-label="Select Architecture Diagram"]') as HTMLSelectElement;
      select.value = b.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(input.value).toBe(b.content);
  });

});
