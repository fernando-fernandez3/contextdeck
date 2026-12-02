import { useEffect, useState } from 'react';
import { Check, ClipboardCopy, Download, Upload, X } from 'lucide-react';
import { api } from '../api';

interface ContextPackModalProps {
  boardSlug: string;
  initialMode: 'export' | 'import';
  onClose: () => void;
  onApplied: () => void;
}

export function ContextPackModal({
  boardSlug,
  initialMode,
  onClose,
  onApplied,
}: ContextPackModalProps) {
  const [mode, setMode] = useState<'export' | 'import'>(initialMode);
  const [packText, setPackText] = useState('');
  const [includeProtocol, setIncludeProtocol] = useState(true);
  const [copied, setCopied] = useState(false);
  const [importText, setImportText] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (mode === 'export') {
      api
        .getContextPack(boardSlug, includeProtocol)
        .then((res) => setPackText(res.markdown))
        .catch((err) => setErrorMsg(err.message));
    }
  }, [boardSlug, includeProtocol, mode]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(packText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleImport = async () => {
    if (!importText.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.applyContextUpdate(boardSlug, importText);
      setStatusMsg(`Applied ${res.appliedCount} update(s) to "${boardSlug}".`);
      setImportText('');
      onApplied();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
    >
      <div
        className="cd-card w-full max-w-3xl rounded-xl overflow-hidden flex flex-col max-h-[85vh]"
        style={{ boxShadow: 'var(--shadow-modal)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-5 py-3.5 border-b border-[var(--border)] bg-[var(--surface-2)]">
          <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface)] p-0.5">
            <button
              type="button"
              onClick={() => setMode('export')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition ${
                mode === 'export'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                  : 'text-[var(--ink-2)] hover:text-[var(--ink)]'
              }`}
            >
              <Download className="w-3.5 h-3.5" />
              Copy pack
            </button>
            <button
              type="button"
              onClick={() => setMode('import')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition ${
                mode === 'import'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                  : 'text-[var(--ink-2)] hover:text-[var(--ink)]'
              }`}
            >
              <Upload className="w-3.5 h-3.5" />
              Paste update
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cd-btn-ghost p-1.5 rounded-md"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto flex-1 space-y-3">
          {mode === 'export' ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-4">
                <p className="text-xs text-[var(--ink-2)]">
                  Paste this compact snapshot into <strong className="text-[var(--ink)]">Grok, ChatGPT, Claude Web</strong>, or any chat without local MCP access.
                </p>
                <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-2)] shrink-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeProtocol}
                    onChange={(e) => setIncludeProtocol(e.target.checked)}
                    className="rounded"
                  />
                  Include JSON sync-back prompt
                </label>
              </div>
              <textarea
                readOnly
                value={packText}
                className="cd-well w-full h-80 rounded-lg p-3.5 font-mono text-xs text-[var(--ink)] focus:outline-none"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="cd-btn-primary inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs"
                >
                  {copied ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <ClipboardCopy className="w-3.5 h-3.5" />
                  )}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="text-xs text-[var(--ink-2)]">
                Paste a response from Grok, ChatGPT, or Claude Web containing a fenced JSON update block.
              </p>
              <textarea
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={'{\n  "baseRevision": 1,\n  "sessionTitle": "Architecture Chat",\n  "harness": "grok",\n  "decisions": [{ "title": "...", "summary": "..." }]\n}'}
                className="cd-input w-full h-72 rounded-lg p-3.5 font-mono text-xs"
              />
              {errorMsg && (
                <div className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)]">
                  {errorMsg}
                </div>
              )}
              {statusMsg && (
                <div className="rounded-lg border border-[var(--ok-border)] bg-[var(--ok-soft)] px-3 py-2 text-xs text-[var(--ok)]">
                  {statusMsg}
                </div>
              )}
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy || !importText.trim()}
                  onClick={handleImport}
                  className="cd-btn-primary inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {busy ? 'Applying...' : 'Apply update'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
