// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { StaleArtifactActions } from '../src/components/ArtifactActions';
import { api } from '../src/api';
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it('Still accurate sends the displayed evaluation token and refuses a missing observation', async () => {
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  const confirm = vi.spyOn(api, 'confirmArtifact').mockResolvedValue({} as never);
  const onUpdated = vi.fn();
  const props = { boardSlug: 'main', artifactType: 'diagram' as const, artifactId: 'diag_1', artifactVersion: 2, expectedAgainst: { dec_1: 'dec_2' }, onUpdated };
  try {
    for (const evaluationId of ['a'.repeat(64), undefined]) {
      await act(async () => { root.render(<StaleArtifactActions {...props} evaluationId={evaluationId} />); });
      const button = [...container.querySelectorAll('button')].find(b => b.textContent === 'Still accurate')!;
      await act(async () => { button.click(); });
      await act(async () => { container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    }
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith('main', 'diagram', 'diag_1', { artifactVersion: 2, expectedAgainst: props.expectedAgainst, evaluationId: 'a'.repeat(64) });
    expect(container.textContent).toContain('Reload before confirming');
    expect(onUpdated).toHaveBeenCalledTimes(2);
  } finally { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); }
});
