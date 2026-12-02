import { useState } from 'react';
import type { ArtifactConfirmation, RefreshJob, RefreshJobArtifactType } from '../types';
import { api } from '../api';
import { StatusBadge } from './Badge';

export function ConfirmationBadges({
  confirmations,
}: {
  confirmations?: Record<string, ArtifactConfirmation>;
}) {
  const entries = Object.entries(confirmations ?? {});
  if (entries.length === 0) return null;

  return (
    <div className="space-y-1">
      {entries.map(([staleDecId, conf]) => (
        <div key={staleDecId} className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
          <StatusBadge status="confirmed" label="Confirmed" />
          <span>
            confirmed by{' '}
            <span className="text-[var(--ink)]">
              {conf.actorType === 'agent' ? `agent (${conf.confirmedBy})` : conf.confirmedBy}
            </span>{' '}
            against <span className="font-mono text-[var(--ink)]">{conf.againstDecisionId}</span>
            {conf.note ? ` · ${conf.note}` : ''}
          </span>
        </div>
      ))}
    </div>
  );
}

interface StaleArtifactActionsProps {
  boardSlug: string;
  artifactType: RefreshJobArtifactType;
  artifactId: string;
  artifactVersion: number;
  evaluationId?: string;
  expectedAgainst: Record<string, string>;
  activeJob?: Pick<RefreshJob, 'id' | 'status' | 'claimedBy'> | null;
  onUpdated: () => void;
}

/**
 * AC7.3 + D17 + H9: Stale artifact actions are strictly two:
 *   1. "Queue refresh" (1-tap creates refresh job)
 *   2. "Still accurate" (human confirmation bound to displayed version + expectedAgainst)
 */
export function StaleArtifactActions({
  boardSlug,
  artifactType,
  artifactId,
  artifactVersion,
  evaluationId,
  expectedAgainst,
  activeJob,
  onUpdated,
}: StaleArtifactActionsProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'queue' | 'confirm' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleQueueRefresh = async () => {
    setBusy('queue');
    setError(null);
    try {
      await api.createRefreshJob(boardSlug, artifactType, artifactId, undefined, evaluationId, artifactVersion);
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evaluationId) { setError('Reload before confirming this artifact.'); onUpdated(); return; }
    setBusy('confirm');
    setError(null);
    try {
      const trimmedNote = note.trim();
      await api.confirmArtifact(boardSlug, artifactType, artifactId, {
        artifactVersion,
        evaluationId,
        expectedAgainst,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      setNote('');
      setConfirmOpen(false);
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // H9: On conflict (409), refresh board state so the human sees the newer decision/version
      onUpdated();
    } finally {
      setBusy(null);
    }
  };

  const isQueuedOrClaimed = activeJob && (activeJob.status === 'queued' || activeJob.status === 'claimed');

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {isQueuedOrClaimed ? (
          <StatusBadge status="refreshing" label="Refreshing" />
        ) : (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleQueueRefresh()}
            className="cd-btn-primary px-2.5 py-1.5 rounded-lg disabled:opacity-50 text-xs transition"
          >
            {busy === 'queue' ? 'Queueing...' : 'Queue refresh'}
          </button>
        )}

        <button
          type="button"
          disabled={busy !== null}
          onClick={() => setConfirmOpen((v) => !v)}
          className="cd-btn-secondary px-2.5 py-1.5 rounded-lg disabled:opacity-50 text-xs transition"
        >
          Still accurate
        </button>
      </div>

      {confirmOpen && (
        <form onSubmit={handleConfirm} className="flex flex-wrap items-center gap-2 pt-1">
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional note"
            className="cd-input flex-1 min-w-[160px] rounded-lg px-2.5 py-1.5 text-xs"
          />
          <button
            type="submit"
            disabled={busy !== null}
            className="cd-btn-primary px-2.5 py-1.5 rounded-lg disabled:opacity-50 text-xs"
          >
            {busy === 'confirm' ? 'Saving...' : 'Confirm'}
          </button>
          <button
            type="button"
            onClick={() => {
              setConfirmOpen(false);
              setNote('');
            }}
            className="cd-btn-ghost px-2 py-1.5 rounded-lg text-xs"
          >
            Cancel
          </button>
        </form>
      )}

      {error && <div className="text-xs text-[var(--danger)]">{error}</div>}
    </div>
  );
}
