import { useMemo, useState } from 'react';
import { AlertTriangle, Plus, Trash2, X } from 'lucide-react';
import type { BoardSnapshot, Task, TaskColumn, TaskPriority } from '../types';
import { api } from '../api';
import { DecisionChip, HarnessBadge, PriorityBadge } from './Badge';

interface TasksLensProps {
  snapshot: BoardSnapshot;
  embedded?: boolean;
  onRefresh: () => void;
  onInspectDecision?: (decisionId: string) => void;
}

const COLUMNS: Array<{ id: TaskColumn; label: string }> = [
  { id: 'backlog', label: 'Backlog' },
  { id: 'in_progress', label: 'In Progress' },
  { id: 'in_review', label: 'In Review' },
  { id: 'done', label: 'Done' },
];

export function TasksLens({ snapshot, embedded = false, onRefresh, onInspectDecision }: TasksLensProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');
  const [modalTask, setModalTask] = useState<Task | 'new' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [title, setTitle] = useState('');
  const [column, setColumn] = useState<TaskColumn>('backlog');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [assignee, setAssignee] = useState('human');
  const [description, setDescription] = useState('');
  const [decisionsRaw, setDecisionsRaw] = useState('');

  const staleTaskIds = new Set(
    snapshot.drift.staleArtifacts
      .filter((s) => s.artifactType === 'task')
      .map((s) => s.artifactId),
  );

  const assignees = useMemo(() => {
    const set = new Set<string>();
    for (const t of snapshot.tasks) set.add(t.assignee || 'unassigned');
    return ['all', ...Array.from(set)];
  }, [snapshot.tasks]);

  const visibleTasks = useMemo(() => {
    if (assigneeFilter === 'all') return snapshot.tasks;
    return snapshot.tasks.filter((t) => (t.assignee || 'unassigned') === assigneeFilter);
  }, [snapshot.tasks, assigneeFilter]);

  const openNewModal = () => {
    setTitle('');
    setColumn('backlog');
    setPriority('medium');
    setAssignee('human');
    setDescription('');
    setDecisionsRaw('');
    setConfirmDelete(false);
    setModalTask('new');
  };

  const openEditModal = (task: Task) => {
    setTitle(task.title);
    setColumn(task.column);
    setPriority(task.priority);
    setAssignee(task.assignee);
    setDescription(task.description);
    setDecisionsRaw(task.linkedDecisionIds.join(', '));
    setConfirmDelete(false);
    setModalTask(task);
  };

  const handleMove = async (task: Task, targetColumn: TaskColumn) => {
    if (task.column === targetColumn) return;
    await api.updateTask(snapshot.config.slug, task.id, { column: targetColumn });
    onRefresh();
  };

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !modalTask) return;
    const linkedDecisionIds = decisionsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (modalTask === 'new') {
      await api.createTask(snapshot.config.slug, {
        title: title.trim(),
        column,
        priority,
        assignee: assignee.trim() || 'unassigned',
        description: description.trim(),
        linkedDecisionIds,
      });
    } else {
      await api.updateTask(snapshot.config.slug, modalTask.id, {
        title: title.trim(),
        column,
        priority,
        assignee: assignee.trim() || 'unassigned',
        description: description.trim(),
        linkedDecisionIds,
      });
    }
    setModalTask(null);
    onRefresh();
  };

  const handleDelete = async () => {
    if (!modalTask || modalTask === 'new') return;
    await api.deleteTask(snapshot.config.slug, modalTask.id);
    setModalTask(null);
    onRefresh();
  };

  return (
    <div className="space-y-5 min-w-0" data-cd-region="tasks-board">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {embedded ? (
          <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
            Tasks Board
          </div>
        ) : (
          <div>
            <h1 className="text-lg font-bold tracking-tight text-[var(--ink)]">Work Board</h1>
            <p className="text-xs text-[var(--ink-2)] mt-0.5">
              Click any card to edit, drag across lanes, or filter by owner.
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 max-w-full">
          <div className="inline-flex flex-wrap rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5 max-w-full">
            {assignees.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => setAssigneeFilter(name)}
                className="px-2.5 py-1 rounded-md text-[11px] font-medium transition"
                style={{
                  background: assigneeFilter === name ? 'var(--surface)' : 'transparent',
                  color: assigneeFilter === name ? 'var(--ink)' : 'var(--muted)',
                }}
              >
                {name === 'all' ? 'All' : name}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={openNewModal}
            className="cd-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs"
          >
            <Plus className="w-3.5 h-3.5" /> New Task
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {COLUMNS.map((col) => {
          const cards = visibleTasks.filter((t) => t.column === col.id);
          return (
            <div
              key={col.id}
              onDragOver={(e) => e.preventDefault()}
              onDrop={async () => {
                if (!draggingId) return;
                const task = snapshot.tasks.find((t) => t.id === draggingId);
                setDraggingId(null);
                if (task) await handleMove(task, col.id);
              }}
              className="cd-well rounded-xl p-3 min-h-[340px] xl:min-h-[460px] flex flex-col gap-3 min-w-0"
            >
              <div className="flex items-center justify-between px-1.5 py-0.5">
                <h3 className="text-[11px] font-mono font-semibold uppercase tracking-wider text-[var(--ink-2)]">
                  {col.label}
                </h3>
                <span className="text-[11px] font-mono text-[var(--muted)] bg-[var(--surface)] border border-[var(--border)] px-1.5 py-0.5 rounded">
                  {cards.length}
                </span>
              </div>

              <div className="space-y-2.5 flex-1">
                {cards.map((task) => {
                  const isStale = staleTaskIds.has(task.id);
                  return (
                    <div
                      key={task.id}
                      draggable
                      onDragStart={() => setDraggingId(task.id)}
                      onDragEnd={() => setDraggingId(null)}
                      onClick={() => openEditModal(task)}
                      className="cd-card rounded-lg hover:border-[var(--border-strong)] p-3.5 space-y-2.5 cursor-pointer transition min-w-0"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[10px] text-[var(--muted)] truncate">
                          {task.id}
                        </span>
                        <PriorityBadge priority={task.priority} />
                      </div>

                      <div className="text-xs font-semibold text-[var(--ink)] leading-snug break-words">
                        {task.title}
                      </div>

                      {task.description && (
                        <p className="text-[11px] text-[var(--ink-2)] line-clamp-3 leading-relaxed break-words">
                          {task.description}
                        </p>
                      )}

                      {isStale && (
                        <div className="flex items-center gap-1.5 text-[10px] font-medium text-[var(--warn)] bg-[var(--warn-soft)] border border-[var(--warn-border)] rounded px-2 py-1">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          Linked decision superseded
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--border)]">
                        <HarnessBadge harness={task.assignee} />
                        <select
                          aria-label="Move column"
                          value={task.column}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => void handleMove(task, e.target.value as TaskColumn)}
                          className="cd-input rounded text-[10px] px-1.5 py-0.5 cursor-pointer"
                        >
                          {COLUMNS.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      {task.linkedDecisionIds.length > 0 && (
                        <div
                          className="flex flex-wrap gap-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {task.linkedDecisionIds.map((d) => (
                            <DecisionChip
                              key={d}
                              id={d}
                              decisions={snapshot.decisions}
                              onInspect={(id) => onInspectDecision?.(id)}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {modalTask && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={() => setModalTask(null)}
        >
          <form
            onSubmit={handleSaveModal}
            onClick={(e) => e.stopPropagation()}
            className="cd-card w-full max-w-md rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">
                {modalTask === 'new' ? 'Create Task' : `Edit ${modalTask.id}`}
              </h3>
              <button
                type="button"
                onClick={() => setModalTask(null)}
                className="cd-btn-ghost p-1 rounded"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Title</label>
                <input
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Column</label>
                  <select
                    value={column}
                    onChange={(e) => setColumn(e.target.value as TaskColumn)}
                    className="cd-input w-full rounded-lg px-2 py-2 text-xs"
                  >
                    {COLUMNS.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Priority</label>
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as TaskPriority)}
                    className="cd-input w-full rounded-lg px-2 py-2 text-xs"
                  >
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="urgent">urgent</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Assignee</label>
                  <input
                    value={assignee}
                    onChange={(e) => setAssignee(e.target.value)}
                    placeholder="claude-code"
                    className="cd-input w-full rounded-lg px-2 py-2 text-xs"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Description</label>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Linked Decisions (optional)
                </label>
                <input
                  value={decisionsRaw}
                  onChange={(e) => setDecisionsRaw(e.target.value)}
                  placeholder="dec_001, dec_002"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              {modalTask !== 'new' ? (
                confirmDelete ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleDelete()}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[var(--danger-soft)] border border-[var(--danger-border)] text-[var(--danger)]"
                    >
                      Confirm Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      className="cd-btn-ghost px-2 py-1.5 rounded-lg text-xs"
                    >
                      Keep
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="cd-btn-ghost inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs hover:text-[var(--danger)]"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Delete
                  </button>
                )
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setModalTask(null)} className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs">
                  Cancel
                </button>
                <button type="submit" className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs">
                  {modalTask === 'new' ? 'Create Task' : 'Save Changes'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
