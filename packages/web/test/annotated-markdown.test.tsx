// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnnotatedMarkdown } from '../src/components/AnnotatedText';
import type { Annotation } from '../src/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeNote(id: string, selectedText: string): Annotation {
  return {
    id,
    kind: 'note',
    status: 'resolved',
    lens: 'brief',
    selectedText,
    regionLabel: 'brief-document',
    regionRect: null,
    prompt: 'Remember this invariant.',
    response: '',
    runnerHarness: 'auto',
    targetSessionId: null,
    resultingDecisionId: null,
    savedToMastery: false,
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-29T00:00:00.000Z',
  };
}

describe('AnnotatedMarkdown note mark lifecycle', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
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

  it('removes existing inline note marks when the last note is deleted', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const content = 'ContextDeck stores **local-first** board state in Git.';
    const onOpenNote = vi.fn();

    await act(async () => {
      root!.render(
        <AnnotatedMarkdown
          content={content}
          notes={[makeNote('ann_note1', 'local-first')]}
          onOpenNote={onOpenNote}
        />,
      );
    });

    const marksBefore = container.querySelectorAll('span.cd-note-mark');
    expect(marksBefore).toHaveLength(1);
    expect(marksBefore[0]?.textContent).toBe('local-first');

    // Delete the last note -> notes array becomes empty while content stays unchanged
    await act(async () => {
      root!.render(<AnnotatedMarkdown content={content} notes={[]} onOpenNote={onOpenNote} />);
    });

    const marksAfter = container.querySelectorAll('span.cd-note-mark');
    expect(marksAfter).toHaveLength(0);
    expect(container.textContent).toContain('local-first');
  });
});
