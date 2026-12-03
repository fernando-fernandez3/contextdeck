import { z } from 'zod';

export const HarnessIdSchema = z.enum([
  'claude-code',
  'codex',
  'antigravity',
  'cursor',
  'grok',
  'git',
  'human',
]);
export type HarnessId = z.infer<typeof HarnessIdSchema>;

export const HealthStatusSchema = z.enum(['on-track', 'shipping', 'pivoting', 'at-risk']);
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

export const WorkItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  detail: z.string(),
  files: z.array(z.string()).default([]),
  harness: HarnessIdSchema.optional(),
  branch: z.string().optional(),
  priority: z.enum(['high', 'medium', 'low']).optional(),
});
export type WorkItem = z.infer<typeof WorkItemSchema>;

export const DecisionSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['accepted', 'open', 'superseded']).default('accepted'),
  choice: z.string(),
  rationale: z.string(),
  tradeoff: z.string(),
  supersededBy: z.string().optional(),
  linkedNodeIds: z.array(z.string()).default([]),
  source: HarnessIdSchema.default('git'),
  recordedAt: z.string(),
  pinned: z.boolean().optional(),
});
export type Decision = z.infer<typeof DecisionSchema>;

export const OpenQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  context: z.string(),
  options: z.array(z.string()).default([]),
  linkedNodeIds: z.array(z.string()).default([]),
  askedBy: HarnessIdSchema.default('human'),
  askedAt: z.string(),
});
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>;

export const ArchLayerSchema = z.object({
  id: z.string(),
  label: z.string(),
  subtitle: z.string(),
  order: z.number().int(),
});
export type ArchLayer = z.infer<typeof ArchLayerSchema>;

export const ArchNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  layerId: z.string(),
  kind: z.enum(['ui', 'engine', 'storage', 'integration', 'pipeline', 'runtime']),
  summary: z.string(),
  deepDive: z.string(),
  whyThisDesign: z.string(),
  files: z.array(z.string()).default([]),
  keySymbols: z.array(z.string()).default([]),
  decisionIds: z.array(z.string()).default([]),
  metrics: z.string().optional(),
});
export type ArchNode = z.infer<typeof ArchNodeSchema>;

export const ArchEdgeSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  label: z.string(),
  protocol: z.string(),
  payload: z.string(),
  isCriticalPath: z.boolean().optional(),
});
export type ArchEdge = z.infer<typeof ArchEdgeSchema>;

export const ExecutionFlowStepSchema = z.object({
  stepNumber: z.number().int(),
  nodeId: z.string(),
  edgeId: z.string().optional(),
  title: z.string(),
  caption: z.string(),
  dataSample: z.string().optional(),
});
export type ExecutionFlowStep = z.infer<typeof ExecutionFlowStepSchema>;

export const ExecutionFlowSchema = z.object({
  id: z.string(),
  title: z.string(),
  trigger: z.string(),
  summary: z.string(),
  steps: z.array(ExecutionFlowStepSchema),
});
export type ExecutionFlow = z.infer<typeof ExecutionFlowSchema>;

export const CodeTraceSchema = z.object({
  file: z.string(),
  lines: z.string().optional(),
  snippet: z.string(),
  annotation: z.string(),
});
export type CodeTrace = z.infer<typeof CodeTraceSchema>;

export const MentalModelSchema = z.object({
  id: z.string(),
  title: z.string(),
  tagline: z.string(),
  explanation: z.string(),
  analogy: z.string().optional(),
  commonMisconception: z.string(),
  codeTraces: z.array(CodeTraceSchema).default([]),
  relatedNodeIds: z.array(z.string()).default([]),
});
export type MentalModel = z.infer<typeof MentalModelSchema>;

export const MasteryCheckSchema = z.object({
  id: z.string(),
  category: z.enum(['failure-mode', 'tradeoff', 'data-flow', 'recent-change']),
  prompt: z.string(),
  contextHint: z.string(),
  options: z.array(z.string()).min(2).max(5),
  correctIndex: z.number().int().min(0),
  deepExplanation: z.string(),
  relatedNodeIds: z.array(z.string()).default([]),
  relatedDecisionIds: z.array(z.string()).default([]),
});
export type MasteryCheck = z.infer<typeof MasteryCheckSchema>;

export const MasteryProgressSchema = z.object({
  status: z.enum(['unseen', 'nailed', 'revisit']).default('unseen'),
  attempts: z.number().int().default(0),
  lastSelectedIndex: z.number().int().optional(),
  lastReviewedAt: z.string().optional(),
});
export type MasteryProgress = z.infer<typeof MasteryProgressSchema>;

export const VideoChapterSchema = z.object({
  id: z.string(),
  label: z.string(),
  startSec: z.number(),
  endSec: z.number(),
  narration: z.string(),
});
export type VideoChapter = z.infer<typeof VideoChapterSchema>;

export const ExplainerVideoSchema = z.object({
  status: z.enum(['ready', 'rendering', 'available', 'unavailable']),
  fileName: z.string().optional(),
  durationSec: z.number().optional(),
  generatedAt: z.string().optional(),
  revisionAtRender: z.number().int().optional(),
  voice: z.string().optional(),
  chapters: z.array(VideoChapterSchema).default([]),
  error: z.string().optional(),
});
export type ExplainerVideo = z.infer<typeof ExplainerVideoSchema>;

export const HarnessSessionSchema = z.object({
  id: z.string(),
  harness: HarnessIdSchema,
  label: z.string(),
  branch: z.string(),
  summary: z.string(),
  filesTouched: z.array(z.string()).default([]),
  decisionsAdded: z.array(z.string()).default([]),
  startedAt: z.string(),
  lastActiveAt: z.string(),
  seenRevision: z.number().int().default(0),
  status: z.enum(['active', 'synced', 'behind', 'ended']).default('synced'),
});
export type HarnessSession = z.infer<typeof HarnessSessionSchema>;

export const HistoryEntrySchema = z.object({
  revision: z.number().int(),
  timestamp: z.string(),
  trigger: z.enum(['git-commit', 'session-end', 'manual', 'mcp', 'init', 'pack']),
  headSha: z.string().optional(),
  summary: z.string(),
  whatShifted: z.array(z.string()).default([]),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

export const AnnotationKindSchema = z.enum(['note', 'question', 'change']);
export type AnnotationKind = z.infer<typeof AnnotationKindSchema>;

export const AnnotationSchema = z.object({
  id: z.string(),
  kind: AnnotationKindSchema,
  page: z.enum(['state', 'learn']).default('state'),
  targetLabel: z.string().default('Board'),
  selectedText: z.string(),
  comment: z.string(),
  status: z.enum(['open', 'running', 'answered', 'resolved']).default('open'),
  answer: z.string().optional(),
  answeredBy: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Annotation = z.infer<typeof AnnotationSchema>;

export const StorageModeSchema = z.enum(['zero-footprint', 'in-repo']);
export type StorageMode = z.infer<typeof StorageModeSchema>;

export const ExtraRepoSchema = z.object({
  path: z.string(),
  scopePaths: z.array(z.string()).default([]),
});
export type ExtraRepo = z.infer<typeof ExtraRepoSchema>;

export const RepoMetricsSchema = z.object({
  fileCount: z.number().int(),
  totalLoc: z.number().int(),
  languages: z.array(z.object({ name: z.string(), files: z.number().int(), loc: z.number().int() })),
  recentCommits: z.array(
    z.object({
      sha: z.string(),
      subject: z.string(),
      author: z.string(),
      date: z.string(),
      filesChanged: z.number().int().optional(),
    }),
  ),
  dirtyFiles: z.array(z.string()).default([]),
});
export type RepoMetrics = z.infer<typeof RepoMetricsSchema>;

export const BoardDossierSchema = z.object({
  schemaVersion: z.literal(2).default(2),
  storageMode: StorageModeSchema.default('zero-footprint'),
  slug: z.string(),
  title: z.string(),
  tagline: z.string(),
  repoPath: z.string(),
  scopePaths: z.array(z.string()).default([]),
  extraRepos: z.array(ExtraRepoSchema).default([]),
  baseBranch: z.string().optional(),
  branch: z.string(),
  headSha: z.string(),
  revision: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  synthesizedAt: z.string(),
  synthesizer: z.string(),
  lastSyncError: z.string().optional(),
  lastVisitedRevision: z.number().int().default(0),
  metrics: RepoMetricsSchema,
  state: z.object({
    northStar: z.string(),
    executiveSummary: z.string(),
    health: HealthStatusSchema,
    momentumNote: z.string(),
    now: z.array(WorkItemSchema),
    next: z.array(WorkItemSchema),
    blocked: z.array(WorkItemSchema),
    decisions: z.array(DecisionSchema),
    openQuestions: z.array(OpenQuestionSchema),
  }),
  architecture: z.object({
    overview: z.string(),
    layers: z.array(ArchLayerSchema),
    nodes: z.array(ArchNodeSchema),
    edges: z.array(ArchEdgeSchema),
    flows: z.array(ExecutionFlowSchema),
  }),
  learning: z.object({
    mentalModels: z.array(MentalModelSchema),
    masteryChecks: z.array(MasteryCheckSchema),
    masteryProgress: z.record(z.string(), MasteryProgressSchema).default({}),
    explainerVideo: ExplainerVideoSchema.optional(),
  }),
  sessions: z.array(HarnessSessionSchema).default([]),
  annotations: z.array(AnnotationSchema).default([]),
  history: z.array(HistoryEntrySchema).default([]),
});

export type BoardDossier = z.infer<typeof BoardDossierSchema>;

export const BoardSummarySchema = z.object({
  slug: z.string(),
  title: z.string(),
  tagline: z.string(),
  repoPath: z.string(),
  storageMode: StorageModeSchema.default('zero-footprint'),
  branch: z.string(),
  headSha: z.string(),
  revision: z.number().int(),
  health: HealthStatusSchema,
  updatedAt: z.string(),
  synthesizedAt: z.string(),
  hasVideo: z.boolean(),
  unseenChanges: z.number().int(),
  behindSessions: z.number().int(),
  openAnnotations: z.number().int().default(0),
  lastSyncError: z.string().optional(),
});
export type BoardSummary = z.infer<typeof BoardSummarySchema>;
