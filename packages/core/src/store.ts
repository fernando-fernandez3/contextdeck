import { explicitDecisionTopic, capturedChoicesConflict, captureMessageHashes } from './capture-domain.js';
import { semanticCaptureInput, validateSemanticCapture, type SemanticCaptureReceipt } from './semantic-capture.js';
import { artifactDecisionReferences, evaluateArtifactCoverage, type CoverageNotice } from './coverage.js';
import { extractCaptureCandidates, OpenQuestionSchema, type CaptureBatch, type CaptureProvenance, type OpenQuestion } from './capture-domain.js';
import { captureAuthorizationGuard } from './capture-authorization.js';
import { readLocalProject } from './local-projects.js';
import { assertDecisionVersion, decisionIdentity } from './decision-domain.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import fsSync, { createReadStream, existsSync, type Dirent } from 'node:fs';
import yaml from 'js-yaml';
import chokidar, { type FSWatcher } from 'chokidar';
import type { ZodType, ZodTypeDef } from 'zod';
import {
  ActorSchema,
  AnnotationSchema,
  ArtifactConfirmationSchema,
  ArtifactVersionEntrySchema,
  BackfillJobSchema,
  BoardConfigSchema,
  BoardEventSchema,
  ClaimJobInputSchema,
  CompleteJobInputSchema,
  ConfirmArtifactInputSchema,
  ContextUpdatePayloadSchema,
  CreateAnnotationInputSchema,
  CreateBoardInputSchema,
  CreateQuizInputSchema,
  CreateRefreshJobInputSchema,
  DEFAULT_LENSES,
  DecisionSchema,
  DepthBriefSectionSchema,
  DiagramSchema,
  LegacySessionFileSchema,
  MediaArtifactSchema,
  PatchTaskInputSchema,
  QuizAttemptSchema,
  QuizSchema,
  ReaderCursorFileSchema,
  RecordDecisionInputSchema,
  RefreshJobArtifactTypeSchema,
  RefreshJobSchema,
  RegisterSessionInputSchema,
  ReleaseJobInputSchema,
  RenewJobInputSchema,
  SessionCursorSchema,
  SessionMetadataSchema,
  SessionSchema,
  SubmitQuizAttemptInputSchema,
  SyncSessionInputSchema,
  TaskSchema,
  UpdateAnnotationPatchSchema,
  UpdateBoardInputSchema,
  UpdateBriefDepthInputSchema,
  UpdateBriefInputSchema,
  UpdateDecisionPatchSchema,
  UpdateMediaPatchSchema,
  UpdateQuizPatchSchema,
  UpdateSessionPatchSchema,
  UpsertDiagramInputSchema,
  UpsertTaskInputSchema,
  type Actor,
  type Annotation,
  type AnnotationKind,
  type AnnotationStatus,
  type ArtifactConfirmation,
  type ArtifactVersionEntry,
  type BackfillJob,
  type BoardConfig,
  type BoardEvent,
  type BoardSnapshot,
  type CatchUpReport,
  type ClaimedRefreshJob,
  type ContextUpdatePayload,
  type Decision,
  type DecisionStatus,
  type DepthBriefSection,
  type Diagram,
  type DiagramKind,
  type LegacySessionFile,
  type LensConfig,
  type MediaArtifact,
  type MediaKind,
  type PublicRefreshJob,
  type Quiz,
  type QuizAttempt,
  type QuizQuestion,
  type ReaderBoardCursor,
  type ReaderCursorFile,
  type RefreshJob,
  type RefreshJobArtifactType,
  type RefreshJobStatus,
  redactJobLease,
  redactJobsLeases,
  type Session,
  type SessionCursor,
  type SessionMetadata,
  type SessionStatus,
  type Task,
  type TaskColumn,
  type TaskPriority,
} from './schemas.js';
import {
  ConflictError,
  CorruptDataError,
  LockCompromisedError,
  LockTimeoutError,
  NotFoundError,
  SecurityError,
  ValidationError,
} from './errors.js';
import {
  BOARD_SLUG_REGEX,
  ENTITY_ID_REGEX,
  nextSequentialId,
  nowIso,
  shortId,
  slugify,
  validateBoardSlug,
  validateEntityId,
  validateHttpUrl,
} from './ids.js';
import {
  assertContainedPath,
  assertContainedPathSync,
  assertExactContainedPath,
  assertExactContainedPathSync,
  canonicalizePath,
  canonicalizePathSync,
  isPathInside,
} from './paths.js';
import {
  normalizeHarnessName,
  parseSessionExternalRef,
  resolveTrustedProjectRoot,
  sameSessionExternalRef,
} from './runner-config.js';
import {
  classifyProcessGroupIdentitySync,
  readProcessGroupIdentitySync,
  terminateProcessGroup,
} from './process.js';
import {
  CONTEXTDECK_DIR_NAME,
  readGlobalWorkspacePointerBoard,
  resolveContextDeckHome,
} from './workspace.js';
import { routeBoardForCwd, validateBoardParentHierarchy } from './routing.js';
import { parseFrontmatter, stringifyFrontmatter } from './markdown.js';
import {
  buildSessionDriftDigest,
  computeDriftReport,
  computeStaleArtifacts,
  evaluateDecisionStaleness,
  isMeaningfulEvent,
  resolveLatestDecision,
  type SessionDigestResult,
} from './drift.js';
import { computeCatchUp, resolveDefaultReaderId } from './catchup.js';
import {
  TXN_FILENAME,
  atomicWriteFile,
  executeTxnJournal,
  maybeInjectFault,
  streamFileToTempFsync,
  toDeckRelativePath,
  withWorkspaceLock,
  writeTempFileFsync,
  type TxnEventEntry,
  type TxnJournal,
  type TxnOp,
  type WorkspaceLockOptions,
} from './txn.js';

export const DEFAULT_MAX_MEDIA_BYTES = 500 * 1024 * 1024; // 500 MB
export const DEFAULT_JOB_LEASE_TTL_MS = 15 * 60 * 1000; // 15 minutes (D19)
const MAX_ARTIFACT_HISTORY = 10; // AC7.6

function appendArtifactHistory(
  existing: {
    version: number;
    updatedAt: string;
    boardRevisionAtUpdate: number;
    basedOnDecisions: string[];
    filePath?: string;
    history: ArtifactVersionEntry[];
  },
  nextEntry: ArtifactVersionEntry,
): ArtifactVersionEntry[] {
  const base: ArtifactVersionEntry[] =
    existing.history.length > 0
      ? [...existing.history]
      : [
          ArtifactVersionEntrySchema.parse({
            version: existing.version,
            updatedAt: existing.updatedAt,
            boardRevision: existing.boardRevisionAtUpdate,
            basedOnDecisions: existing.basedOnDecisions,
            ...(existing.filePath ? { filePath: existing.filePath } : {}),
          }),
        ];
  base.push(ArtifactVersionEntrySchema.parse(nextEntry));
  return base.slice(-MAX_ARTIFACT_HISTORY);
}

function retainRelevantConfirmations(
  confirmations: Record<string, ArtifactConfirmation>,
  basedOnDecisions: string[],
): Record<string, ArtifactConfirmation> {
  const allowed = new Set(basedOnDecisions);
  const out: Record<string, ArtifactConfirmation> = {};
  for (const [k, v] of Object.entries(confirmations)) {
    if (allowed.has(k)) out[k] = v;
  }
  return out;
}

export interface ContextDeckStoreOptions {
  deckDir: string;
  projectRoot?: string;
  defaultBoard?: string;
  /** Path to `.contextdeck.yaml` pointer in global mode so default board changes are observed dynamically (R2-7). */
  pointerPath?: string;
  maxMediaBytes?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface WatchOptions {
  scope?: 'all' | 'board-configs';
  debounceMs?: number;
}

export interface HookDeliveryAck {
  sessionId: string;
  boardSlug: string;
  revision: number;
  stampCursorThrottle?: boolean;
  now?: string;
}

interface WorkspaceMeta {
  defaultBoard: string;
  updatedAt: string;
}

const DEFAULT_ACTOR: Actor = { type: 'human', label: 'user' };

/** True only if the workspace lock is still held; used to gate cleanup in error paths (R6-1). */
function lockStillOwned(assertActive: () => void): boolean {
  try {
    assertActive();
    return true;
  } catch {
    return false;
  }
}

function formatZodError(err: { issues: Array<{ path: (string | number)[]; message: string }> }): string {
  return err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ');
}

function parseStrict<T>(schema: ZodType<T, ZodTypeDef, unknown>, input: unknown, label: string): T {
  const res = schema.safeParse(input);
  if (!res.success) {
    throw new ValidationError(`Invalid ${label}: ${formatZodError(res.error)}`);
  }
  return res.data;
}

function dumpYaml(data: unknown): string {
  return yaml.dump(data, { lineWidth: 100, noRefs: true, sortKeys: false });
}

async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

async function readFileStrict(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function readYamlStrict<T>(
  filePath: string,
  schema?: ZodType<T, ZodTypeDef, unknown>,
): Promise<T | null> {
  const raw = await readFileStrict(filePath);
  if (raw === null) return null;
  let loaded: unknown;
  try {
    loaded = yaml.load(raw);
  } catch (err) {
    throw new CorruptDataError(
      `Corrupt YAML in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (loaded === null || loaded === undefined) {
    throw new CorruptDataError(`Empty or invalid YAML in ${filePath}`);
  }
  if (!schema) return loaded as T;
  const parsed = schema.safeParse(loaded);
  if (!parsed.success) {
    throw new CorruptDataError(`Schema validation failed for ${filePath}: ${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

async function listFilesStrict(dirPath: string, suffix?: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => {
        if (!e.isFile() && !e.isSymbolicLink()) return false;
        if (e.name.startsWith('.tmp-')) return false;
        return !suffix || e.name.endsWith(suffix);
      })
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

export interface StagedWrite {
  kind: 'write' | 'pre_staged' | 'unlink';
  finalPath: string;
  content?: string | Buffer;
  tmpPath?: string;
  noClobber?: boolean;
}

export interface MutationContext {
  readonly slug: string;
  readonly boardDir: string;
  readonly actor: Actor;
  readonly initialConfig: BoardConfig;
  getCurrentRevision(): number;
  stageFile(finalPath: string, content: string | Buffer, options?: { noClobber?: boolean }): void;
  stagePreStagedFile(tmpPath: string, finalPath: string, options?: { noClobber?: boolean }): void;
  stageDelete(finalPath: string): void;
  addEvent(input: {
    kind: string;
    entityId?: string;
    summary: string;
    details?: Record<string, unknown>;
    actor?: Actor;
  }): BoardEvent;
  markConfigDirty(): void;
  setConfigPatch(
    patch: Partial<
      Pick<BoardConfig, 'title' | 'description' | 'lenses' | 'parentBoard' | 'paths' | 'projectPath' | 'autoBackfill' | 'automaticallyAcceptCapturedDecisions'>
    >,
  ): void;
  onAfterCommit(fn: () => Promise<void>): void;
}

/**
 * Pure quiz scoring helper with explicit AC1.5 divide-by-zero guard (H11).
 */
export function scoreQuizAttempt(
  questions: QuizQuestion[],
  answers: Record<string, number | string | boolean>,
): { score: number; total: number; percentage: number } {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new ValidationError('Quiz has zero questions and cannot be scored.');
  }

  let score = 0;
  for (const q of questions) {
    const userAnswer = answers[q.id];
    if (q.type === 'multiple_choice' && typeof q.correctIndex === 'number') {
      if (Number(userAnswer) === q.correctIndex) score += 1;
    } else if (q.type === 'true_false' && q.correctAnswer !== undefined) {
      if (String(userAnswer).toLowerCase() === q.correctAnswer.toLowerCase()) score += 1;
    } else if (q.type === 'short_answer' && q.correctAnswer) {
      if (
        typeof userAnswer === 'string' &&
        userAnswer.trim().toLowerCase().includes(q.correctAnswer.trim().toLowerCase())
      ) {
        score += 1;
      }
    }
  }

  const total = questions.length;
  const percentage = Math.round((score / total) * 100);
  return { score, total, percentage };
}

/**
 * Verify that `events` contains contiguous revision coverage for every integer revision
 * in `(afterRevision, targetRevision]`. Used to fail closed on missing or partial `events.jsonl`
 * history during optimistic-lock conflict checks and session cursor acknowledgements (P1 #5).
 */
export function checkEventRevisionCoverage(
  events: ReadonlyArray<{ revision: number }>,
  afterRevision: number,
  targetRevision: number,
): { complete: boolean; missingRevisions: number[] } {
  if (targetRevision <= afterRevision) {
    return { complete: true, missingRevisions: [] };
  }
  const present = new Set<number>();
  for (const ev of events) {
    if (ev.revision > afterRevision && ev.revision <= targetRevision) {
      present.add(ev.revision);
    }
  }
  const missingRevisions: number[] = [];
  for (let r = afterRevision + 1; r <= targetRevision; r += 1) {
    if (!present.has(r)) {
      missingRevisions.push(r);
      if (missingRevisions.length >= 20) break;
    }
  }
  return { complete: missingRevisions.length === 0, missingRevisions };
}

/**
 * Reject a symlinked `.contextdeck` deck directory BEFORE canonicalization (P1 #3).
 * If `canonicalProjectRoot` is supplied and `rawDeckDir` is lexically inside it, also rejects
 * any intermediate symbolic link segment between `canonicalProjectRoot` and `rawDeckDir`.
 */
function assertDeckDirNotSymlinkSync(
  rawDeckDir: string,
  canonicalProjectRoot?: string,
  rawProjectRoot?: string,
): void {
  const resolvedDeck = path.resolve(rawDeckDir);
  let walkBase: string | undefined;
  let relToWalk: string | undefined;
  if (canonicalProjectRoot && isPathInside(canonicalProjectRoot, resolvedDeck, false)) {
    walkBase = canonicalProjectRoot;
    relToWalk = path.relative(canonicalProjectRoot, resolvedDeck);
  } else if (rawProjectRoot && canonicalProjectRoot) {
    const resolvedProjectRoot = path.resolve(rawProjectRoot);
    if (isPathInside(resolvedProjectRoot, resolvedDeck, false)) {
      walkBase = canonicalProjectRoot;
      relToWalk = path.relative(resolvedProjectRoot, resolvedDeck);
    }
  }
  if (walkBase && relToWalk) {
    const segments = relToWalk.split(path.sep).filter(Boolean);
    let cur = walkBase;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      try {
        const st = fsSync.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new SecurityError(
            `Access denied: workspace deck path "${cur}" must be a regular directory, not a symbolic link.`,
          );
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          break;
        }
        throw err;
      }
    }
    return;
  }

  try {
    const st = fsSync.lstatSync(resolvedDeck);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new SecurityError(
        `Access denied: workspace deck directory "${resolvedDeck}" must be a regular directory, not a symbolic link.`,
      );
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

export class ContextDeckStore {
  public readonly instanceId: string = crypto.randomBytes(12).toString('hex');
  public readonly rootDir: string;
  public readonly projectRoot?: string;
  public readonly deckDir: string;
  public readonly runtimeDir: string;
  public readonly boardsDir: string;
  public readonly sessionsDir: string;
  public readonly cursorsDir: string;
  public readonly readersDir: string;
  public readonly pointerPath?: string;
  private _defaultBoardHint?: string;
  public readonly maxMediaBytes: number;
  private runtimeEnv?: NodeJS.ProcessEnv;
  private runtimeHomeDir?: string;
  private readonly commitListeners = new Set<
    (info: {
      boardSlug: string;
      revision: number;
      events: BoardEvent[];
      eventKinds: string[];
    }) => void
  >();
  private readonly lastMirrorRevisionByBoard = new Map<string, number>();

  public setRuntimeContext(options: { env?: NodeJS.ProcessEnv; homeDir?: string }): void {
    if (options.env !== undefined) this.runtimeEnv = options.env;
    if (options.homeDir !== undefined) this.runtimeHomeDir = options.homeDir;
  }

  public get defaultBoardHint(): string | undefined {
    return this._defaultBoardHint;
  }

  public onCommit(
    listener: (info: {
      boardSlug: string;
      revision: number;
      events: BoardEvent[];
      eventKinds: string[];
    }) => void,
  ): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  constructor(rootDirOrOptions: string | ContextDeckStoreOptions) {
    if (typeof rootDirOrOptions === 'string') {
      const canonicalRoot = canonicalizePathSync(path.resolve(rootDirOrOptions));
      this.projectRoot = canonicalRoot;
      this.rootDir = canonicalRoot;
      const rawDeckDir = path.join(canonicalRoot, CONTEXTDECK_DIR_NAME);
      assertDeckDirNotSymlinkSync(rawDeckDir, canonicalRoot);
      this.deckDir = canonicalizePathSync(rawDeckDir);
      this.maxMediaBytes = DEFAULT_MAX_MEDIA_BYTES;
    } else {
      const canonicalProjectRoot = rootDirOrOptions.projectRoot
        ? canonicalizePathSync(path.resolve(rootDirOrOptions.projectRoot))
        : undefined;
      const rawDeckDir = path.resolve(rootDirOrOptions.deckDir);
      assertDeckDirNotSymlinkSync(rawDeckDir, canonicalProjectRoot, rootDirOrOptions.projectRoot);
      this.deckDir = canonicalizePathSync(rawDeckDir);
      this.projectRoot = canonicalProjectRoot;
      this.rootDir = this.projectRoot ?? path.dirname(this.deckDir);
      this.pointerPath = rootDirOrOptions.pointerPath
        ? canonicalizePathSync(path.resolve(rootDirOrOptions.pointerPath))
        : undefined;
      this._defaultBoardHint = rootDirOrOptions.defaultBoard
        ? validateBoardSlug(rootDirOrOptions.defaultBoard, 'defaultBoard')
        : undefined;
      this.maxMediaBytes = rootDirOrOptions.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;
      this.runtimeEnv = rootDirOrOptions.env;
      this.runtimeHomeDir = rootDirOrOptions.homeDir;
    }
    this.runtimeDir = path.join(this.deckDir, '.runtime');
    this.boardsDir = path.join(this.deckDir, 'boards');
    this.sessionsDir = path.join(this.deckDir, 'sessions');
    this.cursorsDir = path.join(this.runtimeDir, 'cursors');
    this.readersDir = path.join(this.runtimeDir, 'readers');
  }

  public isInitialized(): boolean {
    return existsSync(this.boardsDir);
  }

  private assertBoardsDirSafeSync(): string {
    const expectedBoardsDir = path.join(canonicalizePathSync(this.deckDir), 'boards');
    const canonicalBoardsDir = canonicalizePathSync(this.boardsDir);
    if (canonicalBoardsDir !== expectedBoardsDir) {
      throw new SecurityError(
        `Access denied: boards directory "${this.boardsDir}" resolves outside workspace deck.`,
      );
    }
    return canonicalBoardsDir;
  }

  private async assertBoardsDirSafe(): Promise<string> {
    const [canonicalDeckDir, canonicalBoardsDir] = await Promise.all([
      canonicalizePath(this.deckDir),
      canonicalizePath(this.boardsDir),
    ]);
    const expectedBoardsDir = path.join(canonicalDeckDir, 'boards');
    if (canonicalBoardsDir !== expectedBoardsDir) {
      throw new SecurityError(
        `Access denied: boards directory "${this.boardsDir}" resolves outside workspace deck.`,
      );
    }
    return canonicalBoardsDir;
  }

  public boardPath(slug: string): string {
    const validSlug = validateBoardSlug(slug);
    const canonicalBoardsDir = this.assertBoardsDirSafeSync();
    const candidate = path.join(canonicalBoardsDir, validSlug);
    const realBoardDir = assertContainedPathSync(canonicalBoardsDir, candidate, {
      label: `board "${validSlug}"`,
    });
    if (realBoardDir !== path.join(canonicalBoardsDir, validSlug)) {
      throw new SecurityError(`Access denied: board "${validSlug}" resolves to an aliased directory.`);
    }
    return realBoardDir;
  }

  private async safeBoardFilePath(slug: string, ...segments: string[]): Promise<string> {
    const boardDir = this.boardPath(slug);
    const target = path.join(boardDir, ...segments);
    return assertExactContainedPath(boardDir, target, {
      label: segments.join('/'),
    });
  }

  private async assertSessionsDirSafe(): Promise<string> {
    const [canonicalDeckDir, canonicalSessionsDir] = await Promise.all([
      canonicalizePath(this.deckDir),
      canonicalizePath(this.sessionsDir),
    ]);
    const expectedSessionsDir = path.join(canonicalDeckDir, 'sessions');
    if (canonicalSessionsDir !== expectedSessionsDir) {
      throw new SecurityError(
        `Access denied: sessions directory "${this.sessionsDir}" resolves outside workspace deck.`,
      );
    }
    return canonicalSessionsDir;
  }

  private async safeSessionFilePath(sessionId: string): Promise<string> {
    const validId = validateEntityId(sessionId, 'sessionId');
    const canonicalSessionsDir = await this.assertSessionsDirSafe();
    const candidate = path.join(canonicalSessionsDir, `${validId}.yaml`);
    const resolved = await assertContainedPath(canonicalSessionsDir, candidate, {
      label: `session "${validId}"`,
    });
    if (resolved !== candidate) {
      throw new SecurityError(`Access denied: session "${validId}" resolves to an aliased file.`);
    }
    return resolved;
  }

  private async assertCursorsDirSafe(): Promise<string> {
    let canonicalDeckDir: string;
    let canonicalRuntimeDir: string;
    let canonicalCursorsDir: string;
    try {
      [canonicalDeckDir, canonicalRuntimeDir, canonicalCursorsDir] = await Promise.all([
        canonicalizePath(this.deckDir),
        canonicalizePath(this.runtimeDir),
        canonicalizePath(this.cursorsDir),
      ]);
    } catch (err) {
      if (err instanceof SecurityError) {
        throw new CorruptDataError(err.message);
      }
      throw err;
    }
    const expectedRuntimeDir = path.join(canonicalDeckDir, '.runtime');
    if (canonicalRuntimeDir !== expectedRuntimeDir) {
      throw new CorruptDataError(
        `Unsafe runtime directory "${this.runtimeDir}": resolves outside workspace deck.`,
      );
    }
    const expectedCursorsDir = path.join(expectedRuntimeDir, 'cursors');
    if (canonicalCursorsDir !== expectedCursorsDir) {
      throw new CorruptDataError(
        `Unsafe cursors directory "${this.cursorsDir}": resolves outside workspace deck.`,
      );
    }
    return canonicalCursorsDir;
  }

  private async safeCursorFilePath(sessionId: string): Promise<string> {
    const validId = validateEntityId(sessionId, 'sessionId');
    const canonicalCursorsDir = await this.assertCursorsDirSafe();
    const candidate = path.join(canonicalCursorsDir, `${validId}.json`);
    let resolved: string;
    try {
      resolved = await assertContainedPath(canonicalCursorsDir, candidate, {
        label: `cursor "${validId}"`,
      });
    } catch (err) {
      if (err instanceof SecurityError) {
        throw new CorruptDataError(err.message);
      }
      throw err;
    }
    if (resolved !== candidate) {
      throw new CorruptDataError(
        `Unsafe cursor file: cursor "${validId}" resolves to an aliased file.`,
      );
    }
    return resolved;
  }

  public async readSessionCursor(sessionId: string): Promise<SessionCursor | null> {
    const cursorPath = await this.safeCursorFilePath(sessionId);
    const raw = await readFileStrict(cursorPath);
    if (raw === null) return null;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new CorruptDataError(
        `Corrupt cursor JSON at ${cursorPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const parsed = SessionCursorSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new CorruptDataError(
        `Invalid cursor schema at ${cursorPath}: ${formatZodError(parsed.error)}`,
      );
    }
    return parsed.data;
  }

  public async writeSessionCursor(cursor: SessionCursor): Promise<void> {
    const validated = SessionCursorSchema.parse(cursor);
    const cursorPath = await this.safeCursorFilePath(validated.sessionId);
    await ensureDir(path.dirname(cursorPath));
    await atomicWriteFile(cursorPath, `${JSON.stringify(validated, null, 2)}\n`);
  }

  private async deleteSessionCursor(sessionId: string): Promise<void> {
    const cursorPath = await this.safeCursorFilePath(sessionId);
    await fs.rm(cursorPath, { force: true });
  }

  private async assertReadersDirSafe(): Promise<string> {
    let canonicalDeckDir: string;
    let canonicalRuntimeDir: string;
    let canonicalReadersDir: string;
    try {
      [canonicalDeckDir, canonicalRuntimeDir, canonicalReadersDir] = await Promise.all([
        canonicalizePath(this.deckDir),
        canonicalizePath(this.runtimeDir),
        canonicalizePath(this.readersDir),
      ]);
    } catch (err) {
      if (err instanceof SecurityError) {
        throw new CorruptDataError(err.message);
      }
      throw err;
    }
    const expectedRuntimeDir = path.join(canonicalDeckDir, '.runtime');
    if (canonicalRuntimeDir !== expectedRuntimeDir) {
      throw new CorruptDataError(
        `Unsafe runtime directory "${this.runtimeDir}": resolves outside workspace deck.`,
      );
    }
    const expectedReadersDir = path.join(expectedRuntimeDir, 'readers');
    if (canonicalReadersDir !== expectedReadersDir) {
      throw new CorruptDataError(
        `Unsafe readers directory "${this.readersDir}": resolves outside workspace deck.`,
      );
    }
    return canonicalReadersDir;
  }

  private async safeReaderFilePath(readerId: string): Promise<string> {
    const validId = validateEntityId(readerId, 'readerId');
    const canonicalReadersDir = await this.assertReadersDirSafe();
    const candidate = path.join(canonicalReadersDir, `${validId}.yaml`);
    let resolved: string;
    try {
      resolved = await assertContainedPath(canonicalReadersDir, candidate, {
        label: `reader "${validId}"`,
      });
    } catch (err) {
      if (err instanceof SecurityError) {
        throw new CorruptDataError(err.message);
      }
      throw err;
    }
    if (resolved !== candidate) {
      throw new CorruptDataError(`Unsafe reader file: reader "${validId}" resolves to an aliased file.`);
    }
    return resolved;
  }

  public async readReaderCursorFile(readerId?: string): Promise<ReaderCursorFile | null> {
    const id = readerId
      ? validateEntityId(readerId, 'readerId')
      : resolveDefaultReaderId({ projectRoot: this.projectRoot });
    const filePath = await this.safeReaderFilePath(id);
    return readYamlStrict(filePath, ReaderCursorFileSchema);
  }

  /**
   * Read per-human, per-board reader cursor from `.runtime/readers/<readerId>.yaml` (AC7.1, D16).
   */
  public async getReaderCursor(
    boardSlug?: string,
    readerId?: string,
  ): Promise<ReaderBoardCursor | null> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const file = await this.readReaderCursorFile(readerId);
    return file?.boards[slug] ?? null;
  }

  /**
   * Acknowledge a displayed board revision for a human reader (AC7.1, AC7.2, D16).
   * Writes ONLY `.runtime/readers/<readerId>.yaml` (never appends reader events to events.jsonl
   * and never bumps board.yaml). Monotonically advances via max().
   */
  private readerHistoryCache = new Map<string, { signature: string; identity: string }>();
  private async readerHistoryIdentity(slug: string, revision: number): Promise<string> {
    const file = await this.safeBoardFilePath(slug, 'events.jsonl');
    const stat = await fs.stat(file, { bigint: true });
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const key = `${slug}:${revision}`;
    const cached = this.readerHistoryCache.get(key);
    if (cached?.signature === signature) return cached.identity;
    const raw = await readFileStrict(file) ?? '';
    const events: BoardEvent[] = raw.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(e => e.revision <= revision);
    if (!checkEventRevisionCoverage(events, 0, revision).complete) throw new ConflictError('Board event history is incomplete. Reload after recovery.');
    const identity = crypto.createHash('sha256').update(JSON.stringify(events)).digest('hex');
    if (this.readerHistoryCache.size > 100) this.readerHistoryCache.clear();
    this.readerHistoryCache.set(key, { signature, identity });
    return identity;
  }

  public async ackReaderCursor(
    boardSlug: string | undefined,
    ackRevision: number,
    options: { readerId?: string; reviewedAt?: string; now?: string; historyIdentity?: string } = {},
  ): Promise<ReaderBoardCursor> {
    if (!Number.isInteger(ackRevision) || ackRevision < 0) {
      throw new ValidationError('ackRevision must be a non-negative integer.');
    }
    const id = options.readerId
      ? validateEntityId(options.readerId, 'readerId')
      : resolveDefaultReaderId({ projectRoot: this.projectRoot });
    const slug = await this.resolveBoardSlug(boardSlug);

    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        const config = await this.readBoardConfig(slug);
        const existingFile = await this.readReaderCursorFile(id);
        const prev = existingFile?.boards[slug];
        const clamped = Math.min(ackRevision, config.revision);
        const observedIdentity = await this.readerHistoryIdentity(slug, clamped);
        if (options.historyIdentity && (ackRevision > config.revision || options.historyIdentity !== observedIdentity)) throw new ConflictError('Board history changed since display. Reload before marking caught up.');
        const previousMatches = prev?.historyIdentity && prev.lastReviewedRevision <= config.revision && prev.historyIdentity === await this.readerHistoryIdentity(slug, prev.lastReviewedRevision);
        const nextRev = Math.max(previousMatches ? prev?.lastReviewedRevision ?? 0 : 0, clamped);
        const nowStr = options.now ?? nowIso();
        // H12: Store min(reviewedAt, now) so sessions created between Catch up display and click
        // are never swallowed, while remaining monotonic against any previous lastReviewedAt.
        let effectiveReviewedAt = nowStr;
        if (options.reviewedAt) {
          const revMs = Date.parse(options.reviewedAt);
          const nowMs = Date.parse(nowStr);
          if (Number.isFinite(revMs) && Number.isFinite(nowMs)) {
            effectiveReviewedAt = revMs <= nowMs ? options.reviewedAt : nowStr;
          }
        }
        if (prev?.lastReviewedAt) {
          const prevMs = Date.parse(prev.lastReviewedAt);
          const effMs = Date.parse(effectiveReviewedAt);
          if (Number.isFinite(prevMs) && Number.isFinite(effMs) && effMs < prevMs) {
            effectiveReviewedAt = prev.lastReviewedAt;
          }
        }
        const nextEntry: ReaderBoardCursor = {
          lastReviewedRevision: nextRev,
          historyIdentity: await this.readerHistoryIdentity(slug, nextRev),
          lastReviewedAt: effectiveReviewedAt,
        };
        const nextFile: ReaderCursorFile = ReaderCursorFileSchema.parse({
          readerId: id,
          boards: {
            ...(existingFile?.boards ?? {}),
            [slug]: nextEntry,
          },
          updatedAt: nowStr,
        });
        const filePath = await this.safeReaderFilePath(id);
        await ensureDir(path.dirname(filePath));
        assertActive();
        await atomicWriteFile(filePath, dumpYaml(nextFile));
        return nextEntry;
      },
      this.deckDir,
    );
  }

  public async getCatchUp(
    boardSlug?: string,
    options: { readerId?: string } = {},
  ): Promise<CatchUpReport> {
    return withWorkspaceLock(this.runtimeDir, () => this.getCatchUpLocked(boardSlug, options), this.deckDir);
  }

  private async getCatchUpLocked(boardSlug?: string, options: { readerId?: string } = {}): Promise<CatchUpReport> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const evaluatedAt = nowIso();
    const [config, savedCursor] = await Promise.all([
      this.readBoardConfig(slug),
      this.getReaderCursor(slug, options.readerId),
    ]);
    const historyIdentity = await this.readerHistoryIdentity(slug, config.revision);
    const cursor = savedCursor && (!savedCursor.historyIdentity || savedCursor.lastReviewedRevision > config.revision || (savedCursor.historyIdentity && savedCursor.historyIdentity !== await this.readerHistoryIdentity(slug, savedCursor.lastReviewedRevision))) ? null : savedCursor;
    const fromRevision = cursor?.lastReviewedRevision ?? 0;

    // H13: Fast short-circuit when already caught up at the board's current revision:
    // skip events, decisions, tasks, diagrams, media, quizzes, jobs, session cursors, and drift,
    // reading ONLY raw session metadata (for hook-created sessions newer than lastReviewedAt).
    if (cursor !== null && fromRevision >= config.revision) {
      const sessions = (await this.listAllRawSessions()).filter((s) => s.board === slug);
      return { historyIdentity, ...computeCatchUp(
        {
          config,
          sessions,
          decisions: [],
          tasks: [],
          diagrams: [],
          media: [],
          quizzes: [],
          jobs: [],
          events: [],
          drift: { staleArtifacts: [] },
        },
        cursor,
        { evaluatedAt },
      ) };
    }

    // H13: Lightweight delta read — readEventsSince (tail only), loadContent: false,
    // raw session metadata (no per-session cursors), and computeStaleArtifacts only (no 40x5000 drift).
    const [events, rawSessions, decisions, tasks, diagrams, media, quizzes, jobs] = await Promise.all([
      this.readEventsSince(slug, fromRevision, config.revision),
      this.listAllRawSessions(),
      this.listDecisions(slug),
      this.listTasks(slug),
      this.listDiagrams(slug, { loadContent: false }),
      this.listMedia(slug, { loadContent: false }),
      this.listQuizzes(slug),
      this.listJobs(slug),
    ]);
    const sessions = rawSessions.filter((s) => s.board === slug);

    const staleArtifacts = computeStaleArtifacts({
      decisions,
      tasks,
      diagrams,
      media,
      quizzes,
      includeTasks: false,
    });

    for (const notice of staleArtifacts) {
      const item = notice.artifactType === 'diagram' ? await this.readDiagramById(slug, notice.artifactId) : notice.artifactType === 'media' ? await this.readMediaById(slug, notice.artifactId, { loadContent: true }) : notice.artifactType === 'quiz' ? quizzes.find(a => a.id === notice.artifactId) : undefined;
      if (item) notice.evaluationId = evaluateArtifactCoverage(item, decisions).identity;
    }
    return { historyIdentity, ...computeCatchUp(
      {
        config,
        sessions,
        decisions,
        tasks,
        diagrams,
        media,
        quizzes,
        jobs,
        events,
        drift: { staleArtifacts },
      },
      cursor,
      { evaluatedAt },
    ) };
  }

  private sessionMetadataFingerprint(meta: SessionMetadata): string {
    return JSON.stringify({
      id: meta.id,
      title: meta.title,
      harness: meta.harness,
      externalRef: meta.externalRef ?? null,
      board: meta.board,
      parentSessionId: meta.parentSessionId,
      relatedSessionIds: meta.relatedSessionIds,
      status: meta.status,
      summary: meta.summary,
      focusFiles: meta.focusFiles,
      source: meta.source ?? 'manual',
      model: meta.model ?? null,
      branchReason: meta.branchReason ?? null,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    });
  }

  /**
   * Migrate pre-B2 board-scoped session files (`boards/<slug>/sessions/<id>.yaml`)
   * to workspace-scoped `<deck>/sessions/<id>.yaml` (metadata only) +
   * `<deck>/.runtime/cursors/<id>.json` (volatile sync state) on first write (D11).
   * Must be called while holding the workspace lock. Does not bump board revisions.
   *
   * - Ignores stray non-slug directories or directories without `board.yaml` (H12).
   * - Detects colliding same-ID sessions with differing board/content before deleting anything:
   *   preserves all conflicting originals, migrates non-conflicting sessions, cleans up empty
   *   legacy `sessions/` dirs, and raises a clear CorruptDataError naming the conflicting paths (H3).
   */
  private async migrateLegacySessionsUnlocked(
    assertActive: () => void,
    options: {
      skipCorrupt?: boolean;
      onCorrupt?: (filePath: string, err: unknown) => void;
    } = {},
  ): Promise<void> {
    const { skipCorrupt = false, onCorrupt } = options;
    let boardEntries;
    try {
      boardEntries = await fs.readdir(this.boardsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }

    const legacyDirs: Array<{ slug: string; safeDir: string }> = [];
    for (const entry of boardEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (!BOARD_SLUG_REGEX.test(entry.name)) continue;
      if (!existsSync(path.join(this.boardsDir, entry.name, 'board.yaml'))) continue;
      const legacySessionDir = path.join(this.boardsDir, entry.name, 'sessions');
      if (existsSync(legacySessionDir)) {
        const safeDir = await this.safeBoardFilePath(entry.name, 'sessions');
        legacyDirs.push({ slug: entry.name, safeDir });
      }
    }
    if (legacyDirs.length === 0) return;

    interface LegacyRecord {
      slug: string;
      safeDir: string;
      legacyPath: string;
      parsed: LegacySessionFile;
      meta: SessionMetadata;
    }

    const byId = new Map<string, LegacyRecord[]>();
    const touchedDirs = new Set<string>();

    for (const { slug, safeDir } of legacyDirs) {
      assertActive();
      touchedDirs.add(safeDir);
      const files = await listFilesStrict(safeDir, '.yaml');
      if (files.length === 0) continue;

      for (const file of files) {
        assertActive();
        const rawCandidate = path.join(safeDir, file);
        const entryStat = await fs.lstat(rawCandidate).catch(() => null);
        if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isFile()) {
          throw new SecurityError(
            `Access denied: legacy session "${file}" must be a regular file, not a symbolic link.`,
          );
        }
        const legacyPath = await assertExactContainedPath(safeDir, rawCandidate, {
          label: `legacy session ${file}`,
        });
        let parsed: LegacySessionFile | null;
        try {
          parsed = await readYamlStrict(legacyPath, LegacySessionFileSchema);
        } catch (err) {
          if (skipCorrupt && err instanceof CorruptDataError) {
            // R2-9: On hook paths, leave corrupt original in place, log it, and migrate the rest
            onCorrupt?.(legacyPath, err);
            continue;
          }
          throw err;
        }
        if (!parsed) continue;

        let meta: SessionMetadata;
        try {
          meta = SessionMetadataSchema.parse({
            id: parsed.id,
            title: parsed.title,
            harness: parsed.harness,
            ...(parsed.externalRef !== undefined ? { externalRef: parsed.externalRef } : {}),
            board: parsed.board ?? slug,
            parentSessionId: parsed.parentSessionId,
            relatedSessionIds: parsed.relatedSessionIds,
            status: parsed.status,
            summary: parsed.summary,
            focusFiles: parsed.focusFiles,
            source: parsed.source ?? 'manual',
            ...(parsed.model !== undefined ? { model: parsed.model } : {}),
            ...(parsed.branchReason !== undefined ? { branchReason: parsed.branchReason } : {}),
            createdAt: parsed.createdAt,
            updatedAt: parsed.updatedAt,
          });
        } catch (err) {
          if (skipCorrupt) {
            onCorrupt?.(legacyPath, err);
            continue;
          }
          throw err;
        }

        const group = byId.get(parsed.id) ?? [];
        group.push({ slug, safeDir, legacyPath, parsed, meta });
        byId.set(parsed.id, group);
      }
    }

    if (byId.size > 0) {
      await ensureDir(this.sessionsDir);
      await this.assertSessionsDirSafe();
    }

    const conflicts: Array<{ id: string; paths: string[] }> = [];

    for (const [id, group] of byId.entries()) {
      assertActive();
      const targetSessionPath = await this.safeSessionFilePath(id);
      let existingWsMeta: SessionMetadata | null = null;
      if (existsSync(targetSessionPath)) {
        try {
          existingWsMeta = await readYamlStrict(targetSessionPath, SessionMetadataSchema);
        } catch (err) {
          if (skipCorrupt && err instanceof CorruptDataError) {
            onCorrupt?.(targetSessionPath, err);
            continue;
          }
          throw err;
        }
      }

      const baselineFingerprint = this.sessionMetadataFingerprint(
        existingWsMeta ?? group[0].meta,
      );
      const hasConflict = group.some(
        (rec) => this.sessionMetadataFingerprint(rec.meta) !== baselineFingerprint,
      );

      if (hasConflict) {
        const conflictPaths = [
          ...(existingWsMeta ? [targetSessionPath] : []),
          ...group.map((rec) => rec.legacyPath),
        ];
        conflicts.push({ id, paths: conflictPaths });
        // Fail closed for this ID: keep all originals untouched on disk
        continue;
      }

      let existingCursor: SessionCursor | null;
      try {
        existingCursor = await this.readSessionCursor(id);
      } catch (err) {
        if (skipCorrupt && err instanceof CorruptDataError) {
          onCorrupt?.(path.join(this.cursorsDir, `${id}.json`), err);
          continue;
        }
        throw err;
      }

      if (!existingWsMeta) {
        assertActive();
        await atomicWriteFile(targetSessionPath, dumpYaml(group[0].meta));
      }

      const nextSynced: Record<string, number> = {
        ...(existingCursor?.syncedRevisions ?? {}),
      };
      let lastActiveAt = existingCursor?.lastActiveAt ?? group[0].parsed.updatedAt;
      for (const rec of group) {
        if (nextSynced[rec.slug] === undefined) {
          nextSynced[rec.slug] = rec.parsed.lastSyncedRevision ?? 0;
        }
        if (rec.parsed.updatedAt > lastActiveAt) {
          lastActiveAt = rec.parsed.updatedAt;
        }
      }

      assertActive();
      await this.writeSessionCursor({
        sessionId: id,
        syncedRevisions: nextSynced,
        lastActiveAt,
        ...(existingCursor?.lastCursorInjectAt
          ? { lastCursorInjectAt: existingCursor.lastCursorInjectAt }
          : {}),
      });

      for (const rec of group) {
        assertActive();
        const verifiedPath = await assertExactContainedPath(rec.safeDir, rec.legacyPath, {
          label: `legacy session ${path.basename(rec.legacyPath)}`,
        });
        const delStat = await fs.lstat(verifiedPath).catch(() => null);
        if (delStat && !delStat.isSymbolicLink() && delStat.isFile()) {
          await fs.rm(verifiedPath, { force: true });
        }
      }
    }

    // Best-effort cleanup of now-empty legacy `boards/<slug>/sessions/` dirs (H12)
    for (const safeDir of touchedDirs) {
      await fs.rmdir(safeDir).catch(() => {});
    }

    if (conflicts.length > 0) {
      const details = conflicts
        .map((c) => `${c.id} (${c.paths.join(' vs ')})`)
        .join('; ');
      const conflictErr = new CorruptDataError(
        `Legacy session migration conflict detected; conflicting originals preserved on disk: ${details}`,
      );
      if (skipCorrupt) {
        onCorrupt?.(conflicts[0].paths[0] ?? this.boardsDir, conflictErr);
      } else {
        throw conflictErr;
      }
    }
  }

  private async ensureBoardDirs(slug: string): Promise<string> {
    const dir = this.boardPath(slug);
    await Promise.all([
      ensureDir(dir),
      ensureDir(this.sessionsDir),
      ensureDir(path.join(dir, 'decisions')),
      ensureDir(path.join(dir, 'tasks')),
      ensureDir(path.join(dir, 'diagrams')),
      ensureDir(path.join(dir, 'media')),
      ensureDir(path.join(dir, 'quizzes')),
      ensureDir(path.join(dir, 'jobs')),
    ]);
    return dir;
  }

  private workspaceMetaPath(): string {
    return path.join(this.deckDir, 'workspace.yaml');
  }

  public async getDefaultBoardSlug(): Promise<string> {
    if (this.pointerPath) {
      // R2-7: Re-read global `.contextdeck.yaml` pointer dynamically so long-running
      // MCP/serve processes immediately observe `cdeck board use <slug>`.
      const pointerBoard = await readGlobalWorkspacePointerBoard(this.pointerPath);
      if (pointerBoard && existsSync(this.boardPath(pointerBoard))) {
        return pointerBoard;
      }
    } else if (this.defaultBoardHint && existsSync(this.boardPath(this.defaultBoardHint))) {
      return this.defaultBoardHint;
    }
    const meta = await readYamlStrict<WorkspaceMeta>(this.workspaceMetaPath());
    if (meta?.defaultBoard) {
      const valid = validateBoardSlug(meta.defaultBoard, 'defaultBoard');
      if (existsSync(this.boardPath(valid))) {
        return valid;
      }
    }
    const boards = await this.listBoards();
    if (boards.length > 0) {
      return boards[0].slug;
    }
    return this.defaultBoardHint ?? 'main';
  }

  public async setDefaultBoard(slug: string): Promise<void> {
    const validSlug = validateBoardSlug(slug);
    await withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        await ensureDir(this.deckDir);
        assertActive();
        await atomicWriteFile(
          this.workspaceMetaPath(),
          dumpYaml({
            defaultBoard: validSlug,
            updatedAt: nowIso(),
          }),
        );
      },
      this.deckDir,
    );
    this._defaultBoardHint = validSlug;
  }

  public async resolveBoardSlug(boardSlug?: string): Promise<string> {
    if (boardSlug !== undefined && boardSlug !== '') {
      return validateBoardSlug(boardSlug);
    }
    return this.getDefaultBoardSlug();
  }

  public async listBoards(): Promise<BoardConfig[]> {
    let entries;
    try {
      entries = await fs.readdir(this.boardsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        await this.assertBoardsDirSafe();
        return [];
      }
      throw err;
    }
    await this.assertBoardsDirSafe();

    const configs: BoardConfig[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue;
      if (!BOARD_SLUG_REGEX.test(entry.name)) continue;
      if (!existsSync(path.join(this.boardsDir, entry.name, 'board.yaml'))) continue;
      const boardDir = this.boardPath(entry.name);
      const expectedBoardYaml = path.join(boardDir, 'board.yaml');
      const boardYaml = await assertContainedPath(boardDir, expectedBoardYaml, {
        label: `board.yaml for "${entry.name}"`,
      });
      if (boardYaml !== expectedBoardYaml) {
        throw new SecurityError(
          `Access denied: board.yaml for "${entry.name}" resolves to an aliased file.`,
        );
      }
      const cfg = await readYamlStrict(boardYaml, BoardConfigSchema);
      if (cfg && cfg.slug === entry.name) configs.push(cfg);
    }
    return configs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public async createBoard(
    rawInput: {
      title: string;
      slug?: string;
      description?: string;
      brief?: string;
      lenses?: LensConfig[];
      parentBoard?: string | null;
      paths?: string[];
      projectPath?: string;
      autoBackfill?: boolean;
      automaticallyAcceptCapturedDecisions?: boolean;
      setAsDefault?: boolean;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<BoardConfig> {
    const input = parseStrict(CreateBoardInputSchema, rawInput, 'createBoard input');
    const validActor = parseStrict(ActorSchema, actor, 'actor');
    const slug = input.slug ? validateBoardSlug(input.slug) : validateBoardSlug(slugify(input.title));

    return withWorkspaceLock(this.runtimeDir, async (assertActive) => {
      this.assertBoardsDirSafeSync();
      await ensureDir(this.boardsDir);
      const dir = this.boardPath(slug);
      const boardYamlPath = path.join(dir, 'board.yaml');

      // D9: Refuse to overwrite an existing board (even if damaged/corrupt)
      if (existsSync(dir) || existsSync(boardYamlPath)) {
        throw new ConflictError(`Board "${slug}" already exists.`);
      }

      const existingBoards = await this.listBoards();
      // D15: Reject self-parent, missing parent, and hierarchy cycles
      validateBoardParentHierarchy(existingBoards, slug, input.parentBoard);

      const now = nowIso();
      const config: BoardConfig = BoardConfigSchema.parse({
        id: shortId('brd'),
        slug,
        title: input.title,
        description: input.description ?? '',
        revision: 1,
        ...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
        ...(input.autoBackfill !== undefined ? { autoBackfill: input.autoBackfill } : {}),
        ...(input.automaticallyAcceptCapturedDecisions !== undefined ? { automaticallyAcceptCapturedDecisions: input.automaticallyAcceptCapturedDecisions } : {}),
        lenses: input.lenses ?? DEFAULT_LENSES,
        ...(input.parentBoard !== undefined ? { parentBoard: input.parentBoard } : {}),
        ...(input.paths !== undefined ? { paths: input.paths } : {}),
        createdAt: now,
        updatedAt: now,
      });

      const initialBrief =
        input.brief ??
        `# ${config.title}\n\n${config.description || 'Shared living mental model for this topic. Any connected agent session can read and update this brief as understanding evolves.'}\n`;

      const initEvent = BoardEventSchema.parse({
        id: shortId('evt'),
        revision: 1,
        timestamp: now,
        actor: validActor,
        kind: 'board.init',
        entityId: config.id,
        summary: `Created board "${config.title}"`,
      });

      const eventsPath = path.join(dir, 'events.jsonl');
      const stagedTmpPaths: string[] = [];
      let createdBoardDir = false;
      try {
        assertActive();
        createdBoardDir = true;
        await this.ensureBoardDirs(slug);
        assertActive();
        const stagedResults = await Promise.allSettled([
          writeTempFileFsync(dir, initialBrief),
          writeTempFileFsync(dir, dumpYaml(config)),
        ]);
        for (const r of stagedResults) {
          if (r.status === 'fulfilled') stagedTmpPaths.push(r.value);
        }
        const firstRejected = stagedResults.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (firstRejected) throw firstRejected.reason;
        const briefTmp = (stagedResults[0] as PromiseFulfilledResult<string>).value;
        const boardTmp = (stagedResults[1] as PromiseFulfilledResult<string>).value;

        const txn: TxnJournal = {
          id: shortId('txn'),
          boardSlug: slug,
          ops: [
            {
              kind: 'rename',
              tmpPath: toDeckRelativePath(this.deckDir, briefTmp),
              finalPath: toDeckRelativePath(this.deckDir, path.join(dir, 'brief.md')),
            },
          ],
          events: [
            {
              eventsPath: toDeckRelativePath(this.deckDir, eventsPath),
              eventId: initEvent.id,
              line: `${JSON.stringify(initEvent)}\n`,
            },
          ],
          boardCommit: {
            tmpPath: toDeckRelativePath(this.deckDir, boardTmp),
            finalPath: toDeckRelativePath(this.deckDir, boardYamlPath),
          },
        };

        const txnPath = path.join(this.runtimeDir, TXN_FILENAME);
        assertActive();
        await atomicWriteFile(txnPath, `${JSON.stringify(txn, null, 2)}\n`);
        await executeTxnJournal(txnPath, txn, {
          deckDir: this.deckDir,
          assertActive,
          allowFaultInjection: true,
          checkEventDedupe: false,
        });
      } catch (err) {
        // R6-1: revalidate ownership itself, not the error type: a lost lock can surface as an unrelated I/O error.
        if (
          !(err instanceof LockCompromisedError) &&
          lockStillOwned(assertActive) &&
          !existsSync(path.join(this.runtimeDir, TXN_FILENAME))
        ) {
          await Promise.all(stagedTmpPaths.map((p) => fs.rm(p, { force: true }).catch(() => {})));
          if (createdBoardDir) {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        }
        throw err;
      }

      const existing = await this.listBoards();
      if (input.setAsDefault || existing.length <= 1) {
        assertActive();
        await atomicWriteFile(
          this.workspaceMetaPath(),
          dumpYaml({ defaultBoard: slug, updatedAt: nowIso() }),
        );
      }

      return config;
    }, this.deckDir);
  }

  public async updateBoard(
    boardSlug: string,
    rawPatch: {
      title?: string;
      description?: string;
      lenses?: LensConfig[];
      parentBoard?: string | null;
      paths?: string[];
      projectPath?: string;
      autoBackfill?: boolean;
      automaticallyAcceptCapturedDecisions?: boolean;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<BoardConfig> {
    const slug = validateBoardSlug(boardSlug);
    const patch = parseStrict(UpdateBoardInputSchema.omit({ actor: true }), rawPatch, 'board update');

    return this.mutate(slug, actor, async (tx) => {
      if (patch.parentBoard !== undefined) {
        const allBoards = await this.listBoards();
        validateBoardParentHierarchy(allBoards, slug, patch.parentBoard);
      }

      const nextPatch: Partial<
        Pick<
          BoardConfig,
          'title' | 'description' | 'lenses' | 'parentBoard' | 'paths' | 'projectPath' | 'autoBackfill' | 'automaticallyAcceptCapturedDecisions'
        >
      > = {};
      if (patch.title !== undefined) nextPatch.title = patch.title;
      if (patch.description !== undefined) nextPatch.description = patch.description;
      if (patch.lenses !== undefined) nextPatch.lenses = patch.lenses;
      if (patch.parentBoard !== undefined) nextPatch.parentBoard = patch.parentBoard;
      if (patch.paths !== undefined) nextPatch.paths = patch.paths;
      if (patch.projectPath !== undefined) nextPatch.projectPath = patch.projectPath;
      if (patch.autoBackfill !== undefined) nextPatch.autoBackfill = patch.autoBackfill;
      if (patch.automaticallyAcceptCapturedDecisions !== undefined) nextPatch.automaticallyAcceptCapturedDecisions = patch.automaticallyAcceptCapturedDecisions;

      tx.setConfigPatch(nextPatch);
      const ev = tx.addEvent({
        kind: 'board.updated',
        entityId: tx.initialConfig.id,
        summary: `Updated board "${patch.title ?? tx.initialConfig.title}" (${slug})`,
      });

      return BoardConfigSchema.parse({
        ...tx.initialConfig,
        ...nextPatch,
        revision: ev.revision,
        updatedAt: ev.timestamp,
      });
    });
  }

  public async updateBoardConfig(
    boardSlug: string | undefined,
    patch: Partial<Pick<BoardConfig, 'title' | 'description' | 'projectPath' | 'autoBackfill' | 'automaticallyAcceptCapturedDecisions'>>,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<BoardConfig> {
    const slug = await this.resolveBoardSlug(boardSlug);
    return this.updateBoard(slug, patch, actor);
  }

  public async ensureDefaultBoard(title = 'Project Context'): Promise<BoardConfig> {
    const boards = await this.listBoards();
    if (boards.length > 0) {
      return boards[0];
    }
    return this.createBoard({ title, slug: 'main', setAsDefault: true });
  }

  /**
   * Single locked, roll-forward transactional mutation entry point (E1, D1).
   * Commit order (D1):
   *   stage temp files (fsync) -> write .runtime/txn.json -> rename/link entities
   *   -> append events + fdatasync -> atomically write board.yaml LAST -> delete txn.json.
   */
  /** Optional adapter policy, checked inside the canonical mutation/cursor lock. */
  protected async validateBoardAccess(_slug: string, _config: BoardConfig): Promise<void> {}

  public async mutate<T>(
    boardSlug: string | undefined,
    actor: Actor,
    fn: (tx: MutationContext) => Promise<T>,
    lockOptions?: WorkspaceLockOptions,
  ): Promise<T> {
    const validActor = parseStrict(ActorSchema, actor, 'actor');

    let committedInfo: {
      boardSlug: string;
      revision: number;
      events: BoardEvent[];
      eventKinds: string[];
    } | null = null;

    const mutationResult = await withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        await this.migrateLegacySessionsUnlocked(assertActive);
        const slug = await this.resolveBoardSlug(boardSlug);
        const boardDir = this.boardPath(slug);
        const initialConfig = await this.readBoardConfig(slug);
        await this.validateBoardAccess(slug, initialConfig);
        const eventsPath = await this.safeBoardFilePath(slug, 'events.jsonl');
        const boardYamlPath = await this.safeBoardFilePath(slug, 'board.yaml');

        let currentRevision = initialConfig.revision;
        let configDirty = false;
        let configPatch: Partial<
          Pick<
            BoardConfig,
            'title' | 'description' | 'lenses' | 'parentBoard' | 'paths' | 'projectPath' | 'autoBackfill' | 'automaticallyAcceptCapturedDecisions'
          >
        > = {};
        const stagedWrites: StagedWrite[] = [];
        const eventsToAppend: TxnEventEntry[] = [];
        const recordedEvents: BoardEvent[] = [];
        const afterCommitHooks: Array<() => Promise<void>> = [];

        const tx: MutationContext = {
          slug,
          boardDir,
          actor: validActor,
          initialConfig,
          getCurrentRevision: () => currentRevision,
          stageFile: (finalPath, content, options) => {
            stagedWrites.push({
              kind: 'write',
              finalPath,
              content,
              noClobber: options?.noClobber,
            });
          },
          stagePreStagedFile: (tmpPath, finalPath, options) => {
            stagedWrites.push({
              kind: 'pre_staged',
              tmpPath,
              finalPath,
              noClobber: options?.noClobber,
            });
          },
          stageDelete: (finalPath) => {
            stagedWrites.push({ kind: 'unlink', finalPath });
          },
          addEvent: (evInput) => {
            currentRevision += 1;
            configDirty = true;
            const ev = BoardEventSchema.parse({
              id: shortId('evt'),
              revision: currentRevision,
              timestamp: nowIso(),
              actor: evInput.actor ?? validActor,
              kind: evInput.kind,
              entityId: evInput.entityId,
              summary: evInput.summary,
              details: evInput.details,
            });
            recordedEvents.push(ev);
            eventsToAppend.push({
              eventsPath: toDeckRelativePath(this.deckDir, eventsPath),
              eventId: ev.id,
              line: `${JSON.stringify(ev)}\n`,
            });
            return ev;
          },
          markConfigDirty: () => {
            configDirty = true;
          },
          setConfigPatch: (patch) => {
            configPatch = { ...configPatch, ...patch };
            configDirty = true;
          },
          onAfterCommit: (hook) => {
            afterCommitHooks.push(hook);
          },
        };

        const result = await fn(tx);
        assertActive();

        if (
          stagedWrites.length === 0 &&
          eventsToAppend.length === 0 &&
          !configDirty &&
          afterCommitHooks.length === 0
        ) {
          return result;
        }

        if (stagedWrites.length > 0 || eventsToAppend.length > 0 || configDirty) {
          // Stage all temp files (fsynced) concurrently BEFORE writing txn.json so the OS/filesystem
          // can coalesce journal flushes while preserving the strict D1 commit barrier.
          const createdTmpFiles: string[] = [];
          const ops: TxnOp[] = [];
          let boardCommit: TxnJournal['boardCommit'];

          try {
            assertActive();
            const pendingTempWrites: Array<{
              slot: number | 'board';
              promise: Promise<string>;
            }> = [];

            for (let i = 0; i < stagedWrites.length; i += 1) {
              const item = stagedWrites[i];
              if (item.kind === 'write') {
                pendingTempWrites.push({
                  slot: i,
                  promise: writeTempFileFsync(path.dirname(item.finalPath), item.content!),
                });
              }
            }

            if (configDirty) {
              const nextConfig: BoardConfig = BoardConfigSchema.parse({
                ...initialConfig,
                ...configPatch,
                revision: currentRevision,
                updatedAt: nowIso(),
              });
              pendingTempWrites.push({
                slot: 'board',
                promise: writeTempFileFsync(boardDir, dumpYaml(nextConfig)),
              });
            }

            const settled = await Promise.allSettled(pendingTempWrites.map((w) => w.promise));
            const stagedTmpBySlot = new Map<number | 'board', string>();
            let firstError: unknown;
            for (let i = 0; i < settled.length; i += 1) {
              const res = settled[i];
              if (res.status === 'fulfilled') {
                createdTmpFiles.push(res.value);
                stagedTmpBySlot.set(pendingTempWrites[i].slot, res.value);
              } else if (firstError === undefined) {
                firstError = res.reason;
              }
            }
            if (firstError !== undefined) {
              throw firstError;
            }

            for (let i = 0; i < stagedWrites.length; i += 1) {
              const item = stagedWrites[i];
              if (item.kind === 'unlink') {
                ops.push({ kind: 'unlink', finalPath: toDeckRelativePath(this.deckDir, item.finalPath) });
              } else if (item.kind === 'write') {
                ops.push({
                  kind: item.noClobber ? 'link_create' : 'rename',
                  tmpPath: toDeckRelativePath(this.deckDir, stagedTmpBySlot.get(i)!),
                  finalPath: toDeckRelativePath(this.deckDir, item.finalPath),
                });
              } else if (item.kind === 'pre_staged') {
                ops.push({
                  kind: item.noClobber ? 'link_create' : 'rename',
                  tmpPath: toDeckRelativePath(this.deckDir, item.tmpPath!),
                  finalPath: toDeckRelativePath(this.deckDir, item.finalPath),
                });
              }
            }

            if (configDirty) {
              boardCommit = {
                tmpPath: toDeckRelativePath(this.deckDir, stagedTmpBySlot.get('board')!),
                finalPath: toDeckRelativePath(this.deckDir, boardYamlPath),
              };
            }

            const txn: TxnJournal = {
              id: shortId('txn'),
              boardSlug: slug,
              ops,
              events: eventsToAppend,
              boardCommit,
            };

            const txnPath = path.join(this.runtimeDir, TXN_FILENAME);
            assertActive();
            await atomicWriteFile(txnPath, `${JSON.stringify(txn, null, 2)}\n`);
            maybeInjectFault('after-txn-write');

            await executeTxnJournal(txnPath, txn, {
              deckDir: this.deckDir,
              assertActive,
              allowFaultInjection: true,
              checkEventDedupe: false,
            });
          } catch (err) {
            // Skip all filesystem cleanup if the lock was compromised (R5-5), and never
            // remove temp files once txn.json exists (roll-forward recovery needs them!).
            // R6-1: revalidate current lock ownership too, since a lost lock can surface as an unrelated I/O error.
            if (
              !(err instanceof LockCompromisedError) &&
              lockStillOwned(assertActive) &&
              !existsSync(path.join(this.runtimeDir, TXN_FILENAME))
            ) {
              await Promise.all(createdTmpFiles.map((p) => fs.rm(p, { force: true }).catch(() => {})));
            }
            throw err;
          }
        }

        for (const hook of afterCommitHooks) {
          assertActive();
          await hook();
        }
        if (recordedEvents.length > 0 || configDirty) {
          committedInfo = {
            boardSlug: slug,
            revision: currentRevision,
            events: recordedEvents,
            eventKinds: recordedEvents.map((e) => e.kind),
          };
        }
        return result;
      },
      this.deckDir,
      lockOptions,
    );

    if (committedInfo !== null) {
      const info: {
        boardSlug: string;
        revision: number;
        events: BoardEvent[];
        eventKinds: string[];
      } = committedInfo;
      const shouldRefreshMirror = info.eventKinds.some(
        (kind) =>
          kind.startsWith('decision.') ||
          kind.startsWith('brief.') ||
          kind.startsWith('task.') ||
          kind.startsWith('diagram.') ||
          kind.startsWith('media.') ||
          kind.startsWith('quiz.') ||
          kind.startsWith('annotation.') ||
          kind.startsWith('session.') ||
          kind === 'board.updated' ||
          kind === 'context_update.applied',
      );
      if (shouldRefreshMirror && !process.env.CONTEXTDECK_FAULT) {
        await this.writeLiveContextMirror(info.boardSlug).catch(() => {});
      }
      for (const listener of this.commitListeners) {
        try {
          listener(info);
        } catch {
          // isolate commit listener errors
        }
      }
    }

    return mutationResult;
  }

  public async readBoardConfig(slug: string): Promise<BoardConfig> {
    const validSlug = validateBoardSlug(slug);
    const cfgPath = await this.safeBoardFilePath(validSlug, 'board.yaml');
    const cfg = await readYamlStrict(cfgPath, BoardConfigSchema);
    if (!cfg) {
      throw new NotFoundError(`Board "${validSlug}" does not exist.`);
    }
    if (cfg.slug !== validSlug) {
      throw new CorruptDataError(
        `Board config slug mismatch in "${cfgPath}": expected "${validSlug}", found "${cfg.slug}".`,
      );
    }
    return cfg;
  }

  /**
   * Synchronously read initial `(slug -> revision)` baselines for all valid boards at server
   * startup BEFORE attaching the file watcher (prevents startup-seeding vs watcher races while
   * isolating malformed sibling boards and ignoring mismatched `cfg.slug !== dirName`).
   */
  public readInitialBoardRevisionsSync(): Map<string, number> {
    const revisions = new Map<string, number>();
    if (!this.isInitialized()) return revisions;
    let entries: Dirent[];
    try {
      entries = fsSync.readdirSync(this.boardsDir, { withFileTypes: true });
    } catch {
      return revisions;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const validSlug = validateBoardSlug(entry.name);
        const cfgPath = assertExactContainedPathSync(
          this.boardsDir,
          path.join(this.boardsDir, validSlug, 'board.yaml'),
          { label: `board ${validSlug} config` },
        );
        const raw = fsSync.readFileSync(cfgPath, 'utf8');
        const loaded = yaml.load(raw);
        const parsed = BoardConfigSchema.safeParse(loaded);
        if (parsed.success && parsed.data.slug === validSlug) {
          revisions.set(validSlug, parsed.data.revision);
        }
      } catch {
        // isolate unreadable/corrupt sibling boards without affecting healthy boards
      }
    }
    return revisions;
  }

  private static fastParseBoardEvent(parsedJson: unknown, eventsPath: string): BoardEvent {
    if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const obj = parsedJson as Record<string, unknown>;
      const actor = obj.actor as Record<string, unknown> | undefined;
      if (
        typeof obj.id === 'string' &&
        ENTITY_ID_REGEX.test(obj.id) &&
        typeof obj.revision === 'number' &&
        Number.isInteger(obj.revision) &&
        obj.revision >= 1 &&
        typeof obj.timestamp === 'string' &&
        obj.timestamp.length >= 10 &&
        typeof obj.kind === 'string' &&
        obj.kind.length >= 1 &&
        typeof obj.summary === 'string' &&
        (obj.entityId === undefined || typeof obj.entityId === 'string') &&
        (obj.details === undefined ||
          (typeof obj.details === 'object' && obj.details !== null && !Array.isArray(obj.details))) &&
        actor !== undefined &&
        typeof actor === 'object' &&
        actor !== null &&
        (actor.type === 'human' || actor.type === 'agent' || actor.type === 'system') &&
        (actor.harness === undefined || typeof actor.harness === 'string') &&
        (actor.sessionId === undefined ||
          (typeof actor.sessionId === 'string' && ENTITY_ID_REGEX.test(actor.sessionId))) &&
        (actor.label === undefined || typeof actor.label === 'string')
      ) {
        return obj as unknown as BoardEvent;
      }
    }
    const parsed = BoardEventSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new CorruptDataError(
        `Invalid event schema in ${eventsPath}: ${formatZodError(parsed.error)}`,
      );
    }
    return parsed.data;
  }

  public async readEvents(slug: string, maxRevision?: number): Promise<BoardEvent[]> {
    const validSlug = validateBoardSlug(slug);
    const eventsPath = await this.safeBoardFilePath(validSlug, 'events.jsonl');
    const raw = await readFileStrict(eventsPath);
    if (raw === null) return [];

    const events: BoardEvent[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch (err) {
        throw new CorruptDataError(
          `Corrupt JSONL line in ${eventsPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const ev = ContextDeckStore.fastParseBoardEvent(parsedJson, eventsPath);
      if (maxRevision === undefined || ev.revision <= maxRevision) {
        events.push(ev);
      }
    }
    return events;
  }

  /**
   * Lightweight reverse-chunk tail reader for events.jsonl (E3 amended).
   * Reads backwards from EOF in 64 KB chunks and stops as soon as it sees
   * an event with revision <= afterRevision, keeping hook/digest latency
   * well under 300ms even with 5,000+ events.
   */
  public async readEventsSince(
    slug: string,
    afterRevision: number,
    maxRevision?: number,
    options?: { requireFile?: boolean },
  ): Promise<BoardEvent[]> {
    const validSlug = validateBoardSlug(slug);
    const eventsPath = await this.safeBoardFilePath(validSlug, 'events.jsonl');
    let fh: fs.FileHandle;
    try {
      fh = await fs.open(eventsPath, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !options?.requireFile) {
        return [];
      }
      throw err;
    }

    const CHUNK_SIZE = 64 * 1024;
    const collected: BoardEvent[] = [];

    const parseEventLine = (lineBuf: Buffer): BoardEvent | null => {
      const trimmed = lineBuf.toString('utf8').trim();
      if (!trimmed) return null;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch (err) {
        throw new CorruptDataError(
          `Corrupt JSONL line in ${eventsPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return ContextDeckStore.fastParseBoardEvent(parsedJson, eventsPath);
    };

    try {
      const stat = await fh.stat();
      let position = stat.size;
      let carry: Buffer = Buffer.alloc(0);
      let done = false;

      while (position > 0 && !done) {
        const readSize = Math.min(CHUNK_SIZE, position);
        position -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        await fh.read(buf, 0, readSize, position);

        // Keep carry as raw bytes and split on 0x0A so multi-byte UTF-8 sequences
        // straddling 32 KB chunk boundaries are never decoded half-way (H5).
        const combined = carry.length > 0 ? Buffer.concat([buf, carry]) : buf;
        let regionStart = 0;

        if (position > 0) {
          const firstNl = combined.indexOf(0x0a);
          if (firstNl === -1) {
            carry = combined;
            continue;
          }
          carry = Buffer.from(combined.subarray(0, firstNl));
          regionStart = firstNl + 1;
        } else {
          carry = Buffer.alloc(0);
        }

        let lineEnd = combined.length;
        while (lineEnd > regionStart) {
          const nlIdx = combined.lastIndexOf(0x0a, lineEnd - 1);
          const lineStart = nlIdx >= regionStart ? nlIdx + 1 : regionStart;
          const lineBuf = combined.subarray(lineStart, lineEnd);
          lineEnd = nlIdx >= regionStart ? nlIdx : regionStart;

          const ev = parseEventLine(lineBuf);
          if (!ev) continue;
          if (ev.revision <= afterRevision) {
            done = true;
            break;
          }
          if (maxRevision === undefined || ev.revision <= maxRevision) {
            collected.push(ev);
          }
        }
      }

      if (!done && carry.length > 0) {
        const ev = parseEventLine(carry);
        if (ev && ev.revision > afterRevision && (maxRevision === undefined || ev.revision <= maxRevision)) {
          collected.push(ev);
        }
      }
    } finally {
      await fh.close();
    }

    collected.reverse();
    return collected;
  }

  /**
   * Reverse-chunk tail reader returning at most the latest `maxMeaningful` meaningful events
   * (plus any intervening events encountered while scanning backward from EOF) with revision <= maxRevision.
   * Keeps SessionStart Context Pack generation O(1) chunks even with 5,000+ events (H7).
   */
  public async readRecentEvents(
    slug: string,
    maxMeaningful = 16,
    maxRevision?: number,
  ): Promise<BoardEvent[]> {
    const validSlug = validateBoardSlug(slug);
    const eventsPath = await this.safeBoardFilePath(validSlug, 'events.jsonl');
    let fh: fs.FileHandle;
    try {
      fh = await fs.open(eventsPath, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }

    const CHUNK_SIZE = 32 * 1024;
    const targetMeaningful = Math.max(1, maxMeaningful);
    const collected: BoardEvent[] = [];
    let meaningfulFound = 0;

    const parseEventLine = (lineBuf: Buffer): BoardEvent | null => {
      const trimmed = lineBuf.toString('utf8').trim();
      if (!trimmed) return null;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch (err) {
        throw new CorruptDataError(
          `Corrupt JSONL line in ${eventsPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const parsed = BoardEventSchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw new CorruptDataError(
          `Invalid event schema in ${eventsPath}: ${formatZodError(parsed.error)}`,
        );
      }
      return parsed.data;
    };

    try {
      const stat = await fh.stat();
      let position = stat.size;
      let carry: Buffer = Buffer.alloc(0);
      let done = false;

      while (position > 0 && !done) {
        const readSize = Math.min(CHUNK_SIZE, position);
        position -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        await fh.read(buf, 0, readSize, position);

        const combined = carry.length > 0 ? Buffer.concat([buf, carry]) : buf;
        let regionStart = 0;

        if (position > 0) {
          const firstNl = combined.indexOf(0x0a);
          if (firstNl === -1) {
            carry = combined;
            continue;
          }
          carry = Buffer.from(combined.subarray(0, firstNl));
          regionStart = firstNl + 1;
        } else {
          carry = Buffer.alloc(0);
        }

        let lineEnd = combined.length;
        while (lineEnd > regionStart) {
          const nlIdx = combined.lastIndexOf(0x0a, lineEnd - 1);
          const lineStart = nlIdx >= regionStart ? nlIdx + 1 : regionStart;
          const lineBuf = combined.subarray(lineStart, lineEnd);
          lineEnd = nlIdx >= regionStart ? nlIdx : regionStart;

          const ev = parseEventLine(lineBuf);
          if (!ev) continue;
          if (maxRevision !== undefined && ev.revision > maxRevision) continue;
          collected.push(ev);
          if (isMeaningfulEvent(ev.kind)) {
            meaningfulFound += 1;
            if (meaningfulFound >= targetMeaningful) {
              done = true;
              break;
            }
          }
        }
      }

      if (!done && carry.length > 0) {
        const ev = parseEventLine(carry);
        if (ev && (maxRevision === undefined || ev.revision <= maxRevision)) {
          collected.push(ev);
        }
      }
    } finally {
      await fh.close();
    }

    collected.reverse();
    return collected;
  }

  private hydrateSession(
    raw: LegacySessionFile & { board: string },
    targetBoard: string,
    cursor: SessionCursor | null,
  ): Session {
    const syncedForBoard = cursor?.syncedRevisions[targetBoard];
    const fallbackSynced =
      targetBoard === raw.board ? (raw.lastSyncedRevision ?? 0) : 0;
    return SessionSchema.parse({
      id: raw.id,
      title: raw.title,
      harness: raw.harness,
      ...(raw.externalRef !== undefined ? { externalRef: raw.externalRef } : {}),
      board: raw.board,
      parentSessionId: raw.parentSessionId,
      relatedSessionIds: raw.relatedSessionIds,
      status: raw.status,
      summary: raw.summary,
      focusFiles: raw.focusFiles,
      source: raw.source ?? 'manual',
      ...(raw.model !== undefined ? { model: raw.model } : {}),
      ...(raw.branchReason !== undefined ? { branchReason: raw.branchReason } : {}),
      lastSyncedRevision: syncedForBoard !== undefined ? syncedForBoard : fallbackSynced,
      ...(cursor?.lastActiveAt !== undefined ? { lastActiveAt: cursor.lastActiveAt } : {}),
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    });
  }

  private async readWorkspaceSessionRaw(
    sessionId: string,
  ): Promise<(LegacySessionFile & { board: string }) | null> {
    const validId = validateEntityId(sessionId, 'sessionId');
    const filePath = await this.safeSessionFilePath(validId);
    const parsed = await readYamlStrict(filePath, LegacySessionFileSchema);
    if (!parsed) return null;
    const board = parsed.board ?? (await this.getDefaultBoardSlug());
    return { ...parsed, board };
  }

  private async listAllRawSessions(options?: {
    skipCorrupt?: boolean;
    onCorrupt?: (filePath: string, err: unknown) => void;
  }): Promise<Array<LegacySessionFile & { board: string }>> {
    const skipCorrupt = Boolean(options?.skipCorrupt);
    const byId = new Map<string, LegacySessionFile & { board: string }>();
    let cachedDefaultBoard: string | undefined;
    const resolveDefault = async (): Promise<string> => {
      if (cachedDefaultBoard === undefined) {
        cachedDefaultBoard = await this.getDefaultBoardSlug();
      }
      return cachedDefaultBoard;
    };

    // 1. Workspace-scoped sessions in `<deck>/sessions/*.yaml` (canonical D11 location), read in parallel (H13)
    const canonicalSessionsDir = await this.assertSessionsDirSafe();
    let wsEntries: Dirent[] = [];
    try {
      wsEntries = await fs.readdir(canonicalSessionsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    const wsYamlEntries = wsEntries
      .filter((e) => e.name.endsWith('.yaml') && !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    const wsResults = await Promise.all(
      wsYamlEntries.map(async (entry) => {
        const candidatePath = path.join(canonicalSessionsDir, entry.name);
        // Fast path for non-symlink regular files inside already-canonicalized sessions dir;
        // any symlink or unusual entry must pass exact canonical identity (no in-dir symlink aliases!).
        if (entry.isSymbolicLink()) {
          throw new SecurityError(
            `Access denied: session "${entry.name}" must be a regular file, not a symbolic link.`,
          );
        }
        const filePath =
          entry.isFile()
            ? candidatePath
            : await assertExactContainedPath(canonicalSessionsDir, candidatePath, {
                label: `session ${entry.name}`,
              });
        try {
          return await readYamlStrict(filePath, LegacySessionFileSchema);
        } catch (err) {
          if (skipCorrupt && err instanceof CorruptDataError) {
            options?.onCorrupt?.(filePath, err);
            return null;
          }
          throw err;
        }
      }),
    );
    for (const parsed of wsResults) {
      if (parsed) {
        const board = parsed.board ?? (await resolveDefault());
        byId.set(parsed.id, { ...parsed, board });
      }
    }

    // 2. Read-only fallback for unmigrated fabf58c board-scoped `boards/<slug>/sessions/*.yaml`
    let boardEntries: Dirent[] = [];
    try {
      boardEntries = await fs.readdir(this.boardsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    for (const entry of boardEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (!BOARD_SLUG_REGEX.test(entry.name)) continue;
      if (!existsSync(path.join(this.boardsDir, entry.name, 'board.yaml'))) continue;
      const legacyDir = path.join(this.boardsDir, entry.name, 'sessions');
      if (!existsSync(legacyDir)) continue;
      const safeDir = await this.safeBoardFilePath(entry.name, 'sessions');
      const legacyFiles = await listFilesStrict(safeDir, '.yaml');
      const legacyResults = await Promise.all(
        legacyFiles.map(async (file) => {
          const rawCandidate = path.join(safeDir, file);
          const lstatInfo = await fs.lstat(rawCandidate).catch(() => null);
          if (!lstatInfo || lstatInfo.isSymbolicLink() || !lstatInfo.isFile()) {
            throw new SecurityError(
              `Access denied: legacy session "${file}" must be a regular file, not a symbolic link.`,
            );
          }
          const filePath = await assertExactContainedPath(safeDir, rawCandidate, {
            label: `legacy session ${file}`,
          });
          try {
            return await readYamlStrict(filePath, LegacySessionFileSchema);
          } catch (err) {
            if (skipCorrupt && err instanceof CorruptDataError) {
              options?.onCorrupt?.(filePath, err);
              return null;
            }
            throw err;
          }
        }),
      );
      for (const parsed of legacyResults) {
        if (parsed && !byId.has(parsed.id)) {
          byId.set(parsed.id, { ...parsed, board: parsed.board ?? entry.name });
        }
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private async readSessionRawAcrossWorkspace(
    sessionId: string,
  ): Promise<(LegacySessionFile & { board: string }) | null> {
    const direct = await this.readWorkspaceSessionRaw(sessionId);
    if (direct) return direct;

    const validId = validateEntityId(sessionId, 'sessionId');
    let boardEntries;
    try {
      boardEntries = await fs.readdir(this.boardsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    for (const entry of boardEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (!BOARD_SLUG_REGEX.test(entry.name)) continue;
      if (!existsSync(path.join(this.boardsDir, entry.name, 'board.yaml'))) continue;
      const legacyDir = path.join(this.boardsDir, entry.name, 'sessions');
      if (!existsSync(legacyDir)) continue;
      const legacyPath = await this.safeBoardFilePath(entry.name, 'sessions', `${validId}.yaml`);
      const parsed = await readYamlStrict(legacyPath, LegacySessionFileSchema);
      if (parsed) {
        return { ...parsed, board: parsed.board ?? entry.name };
      }
    }
    return null;
  }

  public async getSession(sessionId: string, boardForCursor?: string): Promise<Session | null> {
    const raw = await this.readSessionRawAcrossWorkspace(sessionId);
    if (!raw) return null;
    const cursor = await this.readSessionCursor(raw.id);
    return this.hydrateSession(raw, boardForCursor ?? raw.board, cursor);
  }

  public async findSessionByExternalRef(
    externalRef: string,
    harness?: string,
  ): Promise<Session | null> {
    if (!externalRef) return null;
    const all = await this.listAllRawSessions();
    const match = all.find((s) =>
      sameSessionExternalRef(s.externalRef, s.harness, externalRef, harness),
    );
    if (!match) return null;
    const cursor = await this.readSessionCursor(match.id);
    return this.hydrateSession(match, match.board, cursor);
  }

  public async listAllSessions(): Promise<Session[]> {
    const rawAll = await this.listAllRawSessions();
    return Promise.all(
      rawAll.map(async (raw) => {
        const cursor = await this.readSessionCursor(raw.id);
        return this.hydrateSession(raw, raw.board, cursor);
      }),
    );
  }

  /**
   * Lightweight session drift check (E3 amended, D11, AC6.1):
   * Reads ONLY board.yaml, the single session yaml, its runtime cursor, and the tail of events.jsonl.
   * When `boardSlug` is omitted, defaults to the session's bound board (`session.board`).
   */
  public async getSessionDrift(
    boardSlug: string | undefined,
    sessionId: string,
    options: { maxDigestLines?: number } = {},
  ): Promise<
    SessionDigestResult & {
      session: Session;
      currentRevision: number;
    }
  > {
    validateEntityId(sessionId, 'sessionId');
    const raw = await this.readSessionRawAcrossWorkspace(sessionId);
    if (!raw) {
      throw new NotFoundError(`Session "${sessionId}" not found.`);
    }
    const slug = boardSlug ? validateBoardSlug(boardSlug) : validateBoardSlug(raw.board);
    const [config, cursor] = await Promise.all([
      this.readBoardConfig(slug),
      this.readSessionCursor(raw.id),
    ]);
    const session = this.hydrateSession(raw, slug, cursor);

    if (session.lastSyncedRevision >= config.revision) {
      return {
        session,
        currentRevision: config.revision,
        behindBy: 0,
        digest: [],
        digestText: '',
        truncatedCount: 0,
      };
    }

    const tailEvents = await this.readEventsSince(
      slug,
      session.lastSyncedRevision,
      config.revision,
    );

    const digestResult = buildSessionDriftDigest({
      sessionId: session.id,
      lastSyncedRevision: session.lastSyncedRevision,
      currentRevision: config.revision,
      events: tailEvents,
      maxLines: options.maxDigestLines,
    });

    return {
      session,
      currentRevision: config.revision,
      ...digestResult,
    };
  }

  public async listSessions(slug: string): Promise<Session[]> {
    const validSlug = validateBoardSlug(slug);
    const rawAll = await this.listAllRawSessions();
    const matching = rawAll.filter((s) => s.board === validSlug);
    return Promise.all(
      matching.map(async (raw) => {
        const cursor = await this.readSessionCursor(raw.id);
        return this.hydrateSession(raw, validSlug, cursor);
      }),
    );
  }

  public async listDecisions(slug: string): Promise<Decision[]> {
    const dir = await this.safeBoardFilePath(slug, 'decisions');
    const files = await listFilesStrict(dir, '.md');
    const out: Decision[] = [];
    for (const file of files) {
      const filePath = await assertContainedPath(dir, path.join(dir, file), { label: `decision ${file}` });
      const raw = await readFileStrict(filePath);
      if (raw === null) continue;
      let data: Record<string, unknown>;
      let body: string;
      try {
        ({ data, body } = parseFrontmatter<Record<string, unknown>>(raw));
      } catch (err) {
        throw new CorruptDataError(
          `Corrupt frontmatter in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const parsed = DecisionSchema.safeParse({ ...data, rationale: body });
      if (!parsed.success) {
        throw new CorruptDataError(
          `Invalid decision schema in ${filePath}: ${formatZodError(parsed.error)}`,
        );
      }
      out.push(parsed.data);
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  public async listTasks(slug: string): Promise<Task[]> {
    const dir = await this.safeBoardFilePath(slug, 'tasks');
    const files = await listFilesStrict(dir, '.md');
    const out: Task[] = [];
    for (const file of files) {
      const filePath = await assertContainedPath(dir, path.join(dir, file), { label: `task ${file}` });
      const raw = await readFileStrict(filePath);
      if (raw === null) continue;
      let data: Record<string, unknown>;
      let body: string;
      try {
        ({ data, body } = parseFrontmatter<Record<string, unknown>>(raw));
      } catch (err) {
        throw new CorruptDataError(
          `Corrupt frontmatter in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const parsed = TaskSchema.safeParse({ ...data, description: body });
      if (!parsed.success) {
        throw new CorruptDataError(
          `Invalid task schema in ${filePath}: ${formatZodError(parsed.error)}`,
        );
      }
      out.push(parsed.data);
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  public async listDiagrams(
    slug: string,
    options: { loadContent?: boolean } = {},
  ): Promise<Diagram[]> {
    const { loadContent = true } = options;
    const dir = await this.safeBoardFilePath(slug, 'diagrams');
    const metaFiles = await listFilesStrict(dir, '.meta.yaml');
    const out: Diagram[] = [];
    for (const metaFile of metaFiles) {
      const metaPath = await assertContainedPath(dir, path.join(dir, metaFile), {
        label: `diagram meta ${metaFile}`,
      });
      const meta = await readYamlStrict<Record<string, unknown>>(metaPath);
      if (!meta) continue;
      let content = '';
      if (loadContent) {
        const baseName = metaFile.replace(/\.meta\.yaml$/, '');
        const ext = meta.kind === 'excalidraw' ? '.excalidraw' : '.mmd';
        const contentPath = await assertContainedPath(dir, path.join(dir, `${baseName}${ext}`), {
          label: `diagram content ${baseName}${ext}`,
        });
        content = (await readFileStrict(contentPath)) ?? '';
      }
      const parsed = DiagramSchema.safeParse({ ...meta, content });
      if (!parsed.success) {
        throw new CorruptDataError(
          `Invalid diagram schema in ${metaPath}: ${formatZodError(parsed.error)}`,
        );
      }
      out.push(parsed.data);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public async listMedia(slug: string, options: { loadContent?: boolean } = {}): Promise<MediaArtifact[]> {
    const { loadContent = true } = options;
    const dir = await this.safeBoardFilePath(slug, 'media');
    const metaFiles = await listFilesStrict(dir, '.meta.yaml');
    const out: MediaArtifact[] = [];
    for (const metaFile of metaFiles) {
      const metaPath = await assertContainedPath(dir, path.join(dir, metaFile), {
        label: `media meta ${metaFile}`,
      });
      const meta = await readYamlStrict<Record<string, unknown>>(metaPath);
      if (!meta) continue;
      let content = typeof meta.content === 'string' ? meta.content : undefined;
      if (
        loadContent &&
        !content &&
        typeof meta.filePath === 'string' &&
        (meta.kind === 'doc' || meta.kind === 'html' || meta.kind === 'json')
      ) {
        const contentPath = await assertContainedPath(dir, path.join(dir, meta.filePath), {
          label: `media content ${meta.filePath}`,
        });
        content = (await readFileStrict(contentPath)) ?? undefined;
      }
      const parsed = MediaArtifactSchema.safeParse({ ...meta, content });
      if (!parsed.success) {
        throw new CorruptDataError(
          `Invalid media schema in ${metaPath}: ${formatZodError(parsed.error)}`,
        );
      }
      out.push(parsed.data);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public async listQuizzes(slug: string): Promise<Quiz[]> {
    const dir = await this.safeBoardFilePath(slug, 'quizzes');
    const files = await listFilesStrict(dir, '.quiz.json');
    const out: Quiz[] = [];
    for (const file of files) {
      const filePath = await assertContainedPath(dir, path.join(dir, file), { label: `quiz ${file}` });
      const raw = await readFileStrict(filePath);
      if (raw === null) continue;
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch (err) {
        throw new CorruptDataError(
          `Corrupt JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const parsed = QuizSchema.safeParse(json);
      if (!parsed.success) {
        throw new CorruptDataError(
          `Invalid quiz schema in ${filePath}: ${formatZodError(parsed.error)}`,
        );
      }
      out.push(parsed.data);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public async listAnnotations(boardSlug?: string): Promise<Annotation[]> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const dir = await this.safeBoardFilePath(slug, 'annotations');
    const files = await listFilesStrict(dir, '.json');
    const out: Annotation[] = [];
    for (const file of files) {
      try {
        const filePath = await assertExactContainedPath(dir, path.join(dir, file), {
          label: `annotation ${file}`,
        });
        const raw = await readFileStrict(filePath);
        if (raw === null) continue;
        const parsed = AnnotationSchema.safeParse(JSON.parse(raw));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // ignore invalid annotation
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public async readBriefDepth(boardSlug?: string): Promise<DepthBriefSection[]> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const filePath = await this.safeBoardFilePath(slug, 'brief.depth.json');
    try {
      const raw = await readFileStrict(filePath);
      if (raw === null) return [];
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      const out: DepthBriefSection[] = [];
      for (const item of arr) {
        const parsed = DepthBriefSectionSchema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
      }
      return out;
    } catch {
      return [];
    }
  }

  public async updateBriefDepth(
    boardSlug: string | undefined,
    sections: DepthBriefSection[],
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<DepthBriefSection[]> {
    const parsedInput = parseStrict(
      UpdateBriefDepthInputSchema.omit({ actor: true }),
      { sections },
      'brief depth',
    );
    return this.mutate(boardSlug, actor, async (tx) => {
      const filePath = await this.safeBoardFilePath(tx.slug, 'brief.depth.json');
      tx.stageFile(filePath, `${JSON.stringify(parsedInput.sections, null, 2)}\n`);
      tx.addEvent({
        kind: 'brief.depth_updated',
        summary: `Updated depth-layered brief (${parsedInput.sections.length} sections)`,
      });
      return parsedInput.sections;
    });
  }

  private async readBackfillJobsStrict(slug: string): Promise<BackfillJob[]> {
    const filePath = await this.safeBoardFilePath(slug, 'backfill', 'jobs.json');
    const raw = await readFileStrict(filePath);
    if (raw === null) return [];
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new CorruptDataError(
        `Corrupt backfill jobs file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(parsedJson)) {
      throw new CorruptDataError(`Invalid backfill jobs file "${filePath}": expected JSON array.`);
    }
    const out: BackfillJob[] = [];
    for (let i = 0; i < parsedJson.length; i += 1) {
      const parsed = BackfillJobSchema.safeParse(parsedJson[i]);
      if (!parsed.success) {
        throw new CorruptDataError(
          `Invalid backfill job entry #${i} in "${filePath}": ${formatZodError(parsed.error)}`,
        );
      }
      out.push(parsed.data);
    }
    return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  public async listBackfillJobs(boardSlug?: string): Promise<BackfillJob[]> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const historical = await this.readBackfillJobsStrict(slug);
    const jobs = await this.listJobsRaw(slug);
    return historical.map(item => {
      if (!item.refreshJobId) return item;
      const job = jobs.find(j => j.id === item.refreshJobId);
      const status: BackfillJob['status'] = !job || job.status === 'blocked' || job.status === 'failed' ? 'error' : job.status === 'done' ? 'completed' : job.status === 'claimed' ? 'running' : 'queued';
      return { ...item, status, ...(job?.blockedReason ? { error: job.blockedReason } : {}) };
    });
  }

  public async upsertBackfillJob(
    boardSlug: string | undefined,
    job: BackfillJob,
  ): Promise<BackfillJob> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const validated = BackfillJobSchema.parse(job);
    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        assertActive();
        const dir = await this.safeBoardFilePath(slug, 'backfill');
        await ensureDir(dir);
        const jobsPath = await assertExactContainedPath(dir, path.join(dir, 'jobs.json'), {
          label: 'backfill jobs.json',
        });
        // P2 #17: Fail loudly on corrupt jobs.json instead of silently overwriting history with [].
        const list = await this.readBackfillJobsStrict(slug);
        const filtered = list.filter((j) => j.id !== validated.id);
        const next = [validated, ...filtered].slice(0, 40);
        await atomicWriteFile(jobsPath, `${JSON.stringify(next, null, 2)}\n`);
        return validated;
      },
      this.deckDir,
    );
  }

  private static isProcessAlive(pid: number | undefined): boolean {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  public static computeAcceptedDecisionDigest(decisions: Decision[]): string {
    const canonical = decisions
      .filter((d) => d.status === 'accepted')
      .map((d) => `${d.id}|${d.title}|${d.summary}|${d.rationale}|${d.updatedAt}`)
      .sort()
      .join('\n');
    return ContextDeckStore.sha256Hex(canonical);
  }

  /**
   * Mark any abandoned `running` or `queued` backfill jobs whose owner process is no longer alive
   * as interrupted on server startup (P2 #17 — safe when multiple servers run concurrently).
   */
  public async reconcileStaleBackfillJobs(reason = 'Interrupted by server restart'): Promise<number> {
    if (!this.isInitialized()) return 0;
    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        assertActive();
        // Round 7 P2: Enumerate valid boards fault-tolerantly so one corrupt sibling board
        // never blocks startup reconciliation of healthy boards.
        const boardSlugs = Array.from(this.readInitialBoardRevisionsSync().keys());
        let reconciled = 0;
        const finishedAt = nowIso();
        for (const slug of boardSlugs) {
          assertActive();
          let list: BackfillJob[];
          try {
            list = await this.readBackfillJobsStrict(slug);
          } catch {
            // Do not overwrite corrupt jobs.json during startup reconciliation
            continue;
          }
          let changed = false;
          const next = list.map((job) => {
            if (job.status === 'running' || job.status === 'queued') {
              const deadPid = !ContextDeckStore.isProcessAlive(job.ownerPid);
              const reusedSamePid =
                job.ownerPid === process.pid && job.ownerInstanceId !== this.instanceId;
              const startTimeMismatch =
                !deadPid &&
                job.ownerPid !== undefined &&
                typeof job.ownerStartTime === 'string' &&
                job.ownerStartTime.length > 0 &&
                readProcessGroupIdentitySync(job.ownerPid)?.startTime !== job.ownerStartTime;
              if (deadPid || reusedSamePid || startTimeMismatch) {
                changed = true;
                reconciled += 1;
                return BackfillJobSchema.parse({
                  ...job,
                  status: 'error',
                  error: (job.error || reason).slice(0, 1900),
                  finishedAt,
                });
              }
            }
            return job;
          });
          if (changed) {
            const dir = await this.safeBoardFilePath(slug, 'backfill');
            await ensureDir(dir);
            const jobsPath = await assertExactContainedPath(dir, path.join(dir, 'jobs.json'), {
              label: 'backfill jobs.json',
            });
            await atomicWriteFile(jobsPath, `${JSON.stringify(next, null, 2)}\n`);
          }
        }
        return reconciled;
      },
      this.deckDir,
    );
  }

  /**
   * User-private per-workspace runtime directory under `~/.contextdeck/runtime/<workspaceHash>` (P1 #3).
   * Never trusts checkout-local files inside `.contextdeck/.runtime` as OS process signaling authority
   * or backfill scheduling cursor authority.
   */
  public getWorkspaceRuntimeHashSync(): string {
    return ContextDeckStore.sha256Hex(canonicalizePathSync(this.deckDir)).slice(0, 32);
  }

  private getPrivateRuntimeDirSync(create = false): string {
    const home = resolveContextDeckHome({
      env: this.runtimeEnv,
      homeDir: this.runtimeHomeDir,
    });
    const runtimeRoot = path.join(home, 'runtime');
    const wsDir = path.join(runtimeRoot, this.getWorkspaceRuntimeHashSync());
    const myUid = typeof process.getuid === 'function' ? process.getuid() : null;

    const ensureSafePrivateDir = (dirPath: string): string => {
      let st: fsSync.Stats | null = null;
      try {
        st = fsSync.lstatSync(dirPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (!st) {
        if (!create) return dirPath;
        fsSync.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
        st = fsSync.lstatSync(dirPath);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new SecurityError(
          `Access denied: user-private runtime directory "${dirPath}" must be a regular directory, not a symbolic link.`,
        );
      }
      if (myUid !== null && st.uid !== myUid) {
        throw new SecurityError(
          `Access denied: user-private runtime directory "${dirPath}" is not owned by the current user.`,
        );
      }
      if (create) {
        try {
          fsSync.chmodSync(dirPath, 0o700);
        } catch {
          // best-effort on non-POSIX filesystems
        }
      }
      return fsSync.realpathSync(dirPath);
    };

    if (create) {
      fsSync.mkdirSync(home, { recursive: true, mode: 0o700 });
    }
    const safeRuntimeRoot = ensureSafePrivateDir(runtimeRoot);
    return ensureSafePrivateDir(path.join(safeRuntimeRoot, this.getWorkspaceRuntimeHashSync()));
  }

  /**
   * Read persisted per-board auto-backfill cursors from user-private storage so offline CLI/MCP
   * supersessions made while the server was down are detected on next startup (P2 #15).
   */
  public readBackfillCursorsSync(): Map<string, number> {
    const out = new Map<string, number>();
    try {
      const dir = this.getPrivateRuntimeDirSync(false);
      const filePath = path.join(dir, 'backfill-cursors.json');
      const noFollow = fsSync.constants.O_NOFOLLOW ?? 0;
      const fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY | noFollow);
      try {
        const st = fsSync.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size > 256 * 1024) return out;
        if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return out;
        const buf = Buffer.alloc(st.size);
        const bytes = st.size > 0 ? fsSync.readSync(fd, buf, 0, st.size, 0) : 0;
        const parsed = JSON.parse(buf.subarray(0, bytes).toString('utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [slug, rev] of Object.entries(parsed as Record<string, unknown>)) {
            if (BOARD_SLUG_REGEX.test(slug) && typeof rev === 'number' && Number.isInteger(rev) && rev >= 0) {
              out.set(slug, rev);
            }
          }
        }
      } finally {
        fsSync.closeSync(fd);
      }
    } catch {
      // missing or unreadable -> empty map
    }
    return out;
  }

  public async writeBackfillCursor(boardSlug: string, revision: number): Promise<void> {
    const validSlug = validateBoardSlug(boardSlug);
    if (!Number.isInteger(revision) || revision < 0) return;
    const dir = this.getPrivateRuntimeDirSync(true);
    const filePath = path.join(dir, 'backfill-cursors.json');
    await withWorkspaceLock(this.runtimeDir, async (assertActive) => {
      const existing = this.readBackfillCursorsSync();
      const nextObj: Record<string, number> = {};
      for (const [k, v] of existing.entries()) {
        nextObj[k] = v;
      }
      nextObj[validSlug] = revision;
      await atomicWriteFile(filePath, `${JSON.stringify(nextObj, null, 2)}\n`, 0o600);
      assertActive();
    }, this.deckDir);
  }

  /**
   * User-private dispatch runtime records under `~/.contextdeck/runtime/<workspaceHash>/dispatches/<dispatchId>.json`
   * (P1 #3, Round 3 P0 + P1 #4). Checkout-local files can NEVER trigger OS process signaling.
   */
  public localDispatchDir(create = false): string {
    return path.join(this.getPrivateRuntimeDirSync(create), 'dispatches');
  }

  private localDispatchFilePathSync(dispatchId: string): string {
    const validDispatch = validateEntityId(dispatchId, 'dispatchId');
    const dir = this.localDispatchDir(true);
    fsSync.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = fsSync.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new SecurityError('Local dispatch runtime directory must be a regular directory.');
    }
    if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
      throw new SecurityError('Local dispatch runtime directory is not owned by the current user.');
    }
    const realDir = fsSync.realpathSync(dir);
    const full = path.join(realDir, `${validDispatch}.json`);
    return full;
  }

  private readLocalDispatchRecordSync(dispatchId: string):
    | {
        status: 'ok';
        record: {
          dispatchId: string;
          boardSlug: string;
          annotationId: string;
          ownerPid: number;
          ownerInstanceId?: string;
          ownerStartTime?: string;
          state: 'spawning' | 'running';
          startedAtMs: number;
          timeoutMs: number;
          runnerPid?: number;
          runnerStartTime?: string;
          terminationPending?: boolean;
        };
      }
    | { status: 'missing' }
    | { status: 'corrupt' } {
    try {
      const validDispatch = validateEntityId(dispatchId, 'dispatchId');
      const dir = this.localDispatchDir(false);
      let dirStat: fsSync.Stats;
      try {
        dirStat = fsSync.lstatSync(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
        return { status: 'corrupt' };
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { status: 'corrupt' };
      if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
        return { status: 'corrupt' };
      }
      const filePath = path.join(fsSync.realpathSync(dir), `${validDispatch}.json`);
      const noFollow = fsSync.constants.O_NOFOLLOW ?? 0;
      let fd: number;
      try {
        fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY | noFollow);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
        return { status: 'corrupt' };
      }
      try {
        const st = fsSync.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size > 16 * 1024) return { status: 'corrupt' };
        if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
          return { status: 'corrupt' };
        }
        const buf = Buffer.alloc(st.size);
        const bytes = st.size > 0 ? fsSync.readSync(fd, buf, 0, st.size, 0) : 0;
        const parsed = JSON.parse(buf.subarray(0, bytes).toString('utf8')) as Record<string, unknown>;
        if (
          parsed.dispatchId !== validDispatch ||
          typeof parsed.boardSlug !== 'string' ||
          typeof parsed.annotationId !== 'string' ||
          typeof parsed.ownerPid !== 'number' ||
          (parsed.state !== 'spawning' && parsed.state !== 'running') ||
          typeof parsed.startedAtMs !== 'number' ||
          typeof parsed.timeoutMs !== 'number'
        ) {
          return { status: 'corrupt' };
        }
        const hasValidRunnerPid =
          typeof parsed.runnerPid === 'number' &&
          Number.isInteger(parsed.runnerPid) &&
          parsed.runnerPid > 1;
        // Round 8 P1: A `running` local dispatch record without a valid runnerPid is corrupt
        // and must NEVER be treated as permission to clear/redispatch a mutating change_request.
        if (parsed.state === 'running' && !hasValidRunnerPid) {
          return { status: 'corrupt' };
        }
        return {
          status: 'ok',
          record: {
            dispatchId: validDispatch,
            boardSlug: parsed.boardSlug,
            annotationId: parsed.annotationId,
            ownerPid: parsed.ownerPid,
            ...(typeof parsed.ownerInstanceId === 'string' && parsed.ownerInstanceId.length > 0
              ? { ownerInstanceId: parsed.ownerInstanceId }
              : {}),
            ...(typeof parsed.ownerStartTime === 'string' && parsed.ownerStartTime.length > 0
              ? { ownerStartTime: parsed.ownerStartTime }
              : {}),
            state: parsed.state,
            startedAtMs: parsed.startedAtMs,
            timeoutMs: parsed.timeoutMs,
            ...(hasValidRunnerPid ? { runnerPid: parsed.runnerPid as number } : {}),
            ...(typeof parsed.runnerStartTime === 'string' && parsed.runnerStartTime.length > 0
              ? { runnerStartTime: parsed.runnerStartTime }
              : {}),
            ...(parsed.terminationPending === true ? { terminationPending: true } : {}),
          },
        };
      } finally {
        fsSync.closeSync(fd);
      }
    } catch {
      return { status: 'corrupt' };
    }
  }

  private writeLocalDispatchRecordSync(record: {
    dispatchId: string;
    boardSlug: string;
    annotationId: string;
    ownerPid: number;
    ownerInstanceId?: string;
    ownerStartTime?: string;
    state: 'spawning' | 'running';
    startedAtMs: number;
    timeoutMs: number;
    runnerPid?: number;
    runnerStartTime?: string;
    terminationPending?: boolean;
  }): void {
    const filePath = this.localDispatchFilePathSync(record.dispatchId);
    const tmpPath = path.join(
      path.dirname(filePath),
      `.tmp-dsp-${crypto.randomBytes(6).toString('hex')}`,
    );
    const fd = fsSync.openSync(tmpPath, 'wx', 0o600);
    try {
      fsSync.writeSync(fd, `${JSON.stringify(record)}\n`, null, 'utf8');
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }
    fsSync.renameSync(tmpPath, filePath);
  }

  /**
   * Mark a user-private dispatch recovery record as `terminationPending` when a supervisor's
   * post-SIGKILL deadline elapsed without confirming that the runner process group exited (P1 #4).
   * Keeps the recovery record intact so subsequent claims or restart recovery can confirm termination.
   */
  public markLocalDispatchTerminationPendingSync(dispatchId: string): void {
    const existingRes = this.readLocalDispatchRecordSync(dispatchId);
    if (existingRes.status !== 'ok') return;
    this.writeLocalDispatchRecordSync({
      ...existingRes.record,
      terminationPending: true,
    });
  }

  /**
   * Synchronously mark a local dispatch as entering spawn BEFORE `child_process.spawn()` runs.
   */
  public recordLocalDispatchSpawningSync(
    dispatchId: string,
    meta: { boardSlug: string; annotationId: string; timeoutMs: number },
  ): void {
    const ownerStartTime = readProcessGroupIdentitySync(process.pid)?.startTime;
    this.writeLocalDispatchRecordSync({
      dispatchId: validateEntityId(dispatchId, 'dispatchId'),
      boardSlug: validateBoardSlug(meta.boardSlug),
      annotationId: validateEntityId(meta.annotationId, 'annotationId'),
      ownerPid: process.pid,
      ownerInstanceId: this.instanceId,
      ...(ownerStartTime ? { ownerStartTime } : {}),
      state: 'spawning',
      startedAtMs: Date.now(),
      timeoutMs: Math.max(5_000, meta.timeoutMs),
    });
  }

  /**
   * Synchronously persist the spawned runner PID and OS start timestamp in the exact tick `spawn()` returns.
   */
  public recordLocalDispatchRunnerSync(dispatchId: string, runnerPid: number): void {
    if (!Number.isInteger(runnerPid) || runnerPid <= 1) return;
    const existingRes = this.readLocalDispatchRecordSync(dispatchId);
    if (existingRes.status !== 'ok') return;
    const identity = readProcessGroupIdentitySync(runnerPid);
    this.writeLocalDispatchRecordSync({
      ...existingRes.record,
      state: 'running',
      runnerPid,
      ...(identity ? { runnerStartTime: identity.startTime } : {}),
    });
  }

  public async clearLocalDispatchRecord(dispatchId: string): Promise<void> {
    try {
      const validDispatch = validateEntityId(dispatchId, 'dispatchId');
      const dir = this.localDispatchDir();
      if (!existsSync(dir)) return;
      const dirStat = await fs.lstat(dir).catch(() => null);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
      const filePath = path.join(await fs.realpath(dir), `${validDispatch}.json`);
      await fs.rm(filePath, { force: true }).catch(() => {});
    } catch {
      // ignore
    }
  }

  /**
   * Verify that any locally tracked detached runner process group for an orphaned dispatch has ended.
   * NEVER signals any PID that was not recorded locally in `.runtime/dispatches/` AND matched by OS
   * process group + `lstart` timestamp (closes Round 3 P0 + Round 2 P1 #4).
   * Fails closed on corrupt/unreadable local records for `change_request` (Round 7 P1).
   * Returns `true` iff it is safe to clear/reclaim the orphaned dispatch.
   */
  private async ensureOrphanedDispatchStopped(
    boardSlug: string,
    annotationId: string,
    annotationKind: Annotation['kind'],
    dispatchId: string,
    recordedOwnerPid: number | undefined,
  ): Promise<boolean> {
    const localRes = this.readLocalDispatchRecordSync(dispatchId);
    if (localRes.status === 'corrupt') {
      // Round 7 P1: Never treat an unreadable or malformed local runtime record as permission
      // to reclaim a potentially still-running mutating change_request.
      return annotationKind !== 'change_request';
    }
    if (localRes.status === 'missing') {
      // No local runtime record on this host (e.g. imported annotation or never reached spawn) -> never signal any PID!
      return true;
    }
    const localRec = localRes.record;
    if (
      localRec.boardSlug !== boardSlug ||
      localRec.annotationId !== annotationId ||
      (recordedOwnerPid !== undefined && localRec.ownerPid !== recordedOwnerPid)
    ) {
      // Round 8 P1: Mismatched local runtime metadata fails closed for mutating change_request.
      return annotationKind !== 'change_request';
    }
    if (localRec.state === 'spawning') {
      // Round 4 P1: If the server crashed during spawn before recording runnerPid, never auto-reclaim
      // a side-effecting change_request (its timeout timer died with the server). Read-only questions
      // may be cleared once the spawn timeout window elapses.
      if (annotationKind === 'change_request') {
        return false;
      }
      if (Date.now() - localRec.startedAtMs < localRec.timeoutMs) {
        return false;
      }
      await this.clearLocalDispatchRecord(dispatchId);
      return true;
    }
    if (localRec.runnerPid && localRec.runnerPid > 1) {
      const hasValidPosixStartTime =
        process.platform !== 'win32' &&
        Boolean(localRec.runnerStartTime) &&
        localRec.runnerStartTime !== 'win32';
      if (hasValidPosixStartTime) {
        const idStatus = classifyProcessGroupIdentitySync(
          localRec.runnerPid,
          localRec.runnerStartTime!,
        );
        if (idStatus === 'match') {
          const stopped = await terminateProcessGroup(
            localRec.runnerPid,
            1_000,
            localRec.runnerStartTime!,
          );
          if (!stopped) return false;
        } else if (idStatus === 'unverified_alive' && annotationKind === 'change_request') {
          // Never signal an unverified process group, and never auto-reclaim a mutating
          // change_request when an unverified group with that pgid is still alive (e.g. surviving descendants).
          return false;
        }
        // 'gone' or 'reused': original process group has exited and been reaped; safe to clear without signaling.
      } else if (annotationKind === 'change_request') {
        // Never signal or auto-reclaim a mutating change_request when OS verification is unavailable
        // (e.g. Windows or legacy "win32" records).
        return false;
      }
    }
    await this.clearLocalDispatchRecord(dispatchId);
    return true;
  }

  /**
   * Determine whether a `running` annotation's dispatch owner is dead, pending termination confirmation,
   * or superseded by container/OS PID reuse (P1 #4, P2 #8).
   */
  private isAnnotationDispatchOwnerStaleSync(ann: Annotation): boolean {
    if (!ann.dispatchId) return false;
    const localRec = this.readLocalDispatchRecordSync(ann.dispatchId);
    if (localRec.status === 'ok') {
      if (localRec.record.terminationPending === true) {
        return true;
      }
      if (
        localRec.record.ownerPid === process.pid &&
        localRec.record.ownerInstanceId &&
        localRec.record.ownerInstanceId !== this.instanceId
      ) {
        return true;
      }
      if (
        localRec.record.ownerStartTime &&
        ann.ownerPid !== undefined &&
        ContextDeckStore.isProcessAlive(ann.ownerPid)
      ) {
        const currentOwner = readProcessGroupIdentitySync(ann.ownerPid);
        if (currentOwner && currentOwner.startTime !== localRec.record.ownerStartTime) {
          return true;
        }
      }
    }
    return ann.ownerPid !== undefined && !ContextDeckStore.isProcessAlive(ann.ownerPid);
  }

  /**
   * Mark orphaned `running` annotations whose owning dispatch process is dead, PID-reused, or
   * pending termination confirmation as `error` once their runner process group is confirmed stopped
   * (P1 #4, P1 #13, P2 #8).
   */
  public async reconcileStaleAnnotationDispatches(
    reason = 'Interrupted by server restart',
  ): Promise<number> {
    if (!this.isInitialized()) return 0;
    // Round 7 P2: Enumerate valid boards fault-tolerantly so one corrupt sibling board
    // never blocks startup reconciliation of healthy boards.
    const boardSlugs = Array.from(this.readInitialBoardRevisionsSync().keys());
    let reconciled = 0;
    for (const slug of boardSlugs) {
      const anns = await this.listAnnotations(slug).catch(() => []);
      for (const ann of anns) {
        if (
          ann.status === 'running' &&
          ann.dispatchId &&
          this.isAnnotationDispatchOwnerStaleSync(ann)
        ) {
          const safeToClear = await this.ensureOrphanedDispatchStopped(
            slug,
            ann.id,
            ann.kind,
            ann.dispatchId,
            ann.ownerPid,
          );
          if (!safeToClear) {
            continue;
          }
          try {
            await this.completeAnnotationDispatch(
              slug,
              ann.id,
              {
                dispatchId: ann.dispatchId,
                status: 'error',
                error: reason,
              },
              { type: 'system', label: 'startup-reconcile' },
            );
            reconciled += 1;
          } catch {
            // ignore concurrent state changes
          }
        }
      }
    }
    return reconciled;
  }

  public async getWorkspaceFingerprint(): Promise<string> {
    const canonicalDeck = await canonicalizePath(this.deckDir);
    return ContextDeckStore.sha256Hex(canonicalDeck).slice(0, 8);
  }

  public async getExternalMirrorFilename(boardSlug: string): Promise<string> {
    const validSlug = validateBoardSlug(boardSlug);
    const workspaceTag = await this.getWorkspaceFingerprint();
    return `.runtime/mirrors/LIVE_CONTEXT.${workspaceTag}.${validSlug}.md`;
  }

  /**
   * Resolve the persistent deck-level default board from `<deckDir>/workspace.yaml` (or the first
   * board in the deck), independent of caller `.contextdeck.yaml` pointers (P2 #14).
   */
  private async getDeckLevelDefaultBoardSlug(): Promise<string | null> {
    const meta = await readYamlStrict<WorkspaceMeta>(this.workspaceMetaPath());
    if (meta?.defaultBoard) {
      const valid = validateBoardSlug(meta.defaultBoard, 'defaultBoard');
      if (existsSync(this.boardPath(valid))) {
        return valid;
      }
    }
    const boards = await this.listBoards();
    return boards.length > 0 ? boards[0].slug : null;
  }

  public async writeLiveContextMirror(
    boardSlug?: string,
    options: { env?: NodeJS.ProcessEnv; homeDir?: string; strictExternal?: boolean } = {},
  ): Promise<string[]> {
    const slug = await this.resolveBoardSlug(boardSlug);
    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        assertActive();
        // Lightweight mirror-specific read under the workspace lock: skips events.jsonl, diagrams,
        // media files, quizzes, refresh jobs, and drift computation (P2 #19).
        const config = await this.readBoardConfig(slug);
        const briefPath = await this.safeBoardFilePath(slug, 'brief.md');
        const [briefRaw, briefDepth, decisions, tasks, annotations, sessions] = await Promise.all([
          readFileStrict(briefPath),
          this.readBriefDepth(slug),
          this.listDecisions(slug),
          this.listTasks(slug),
          this.listAnnotations(slug),
          this.listSessions(slug),
        ]);
        const brief = briefRaw ?? '';
        const boardMirror = await this.safeBoardFilePath(slug, 'LIVE_CONTEXT.md');
        const existingMirror = await readFileStrict(boardMirror);
        const workspaceTag = await this.getWorkspaceFingerprint();

        const accepted = decisions.filter((d) => d.status === 'accepted');
        const superseded = decisions.filter((d) => d.status === 'superseded');
        const openTasks = tasks.filter((t) => t.column !== 'done');
        const recentQa = annotations.filter((a) => a.kind === 'question' && a.response).slice(0, 5);
        const activeSessions = sessions.filter((s) => s.status === 'active' || s.status === 'paused');

        const lines: string[] = [
          `# ContextDeck Live Context - ${config.title}`,
          `> Board: \`${config.slug}\` | Workspace: \`${workspaceTag}\` | Revision: **r${config.revision}** | Updated: ${config.updatedAt}`,
          `> Auto-generated by ContextDeck. Sibling agent sessions read this file to stay aligned without copy/paste.`,
          '',
        ];

        if (briefDepth.length > 0) {
          lines.push('## At a Glance');
          for (const sec of briefDepth) {
            lines.push(`### ${sec.title}`);
            for (const bullet of sec.glance) lines.push(`- ${bullet}`);
          }
          lines.push('');
        } else if (brief.trim()) {
          lines.push('## Brief', brief.trim().slice(0, 1200), '');
        }

        lines.push(`## Governing Decisions (${accepted.length} accepted)`);
        for (const d of accepted) {
          lines.push(`- **${d.id} - ${d.title}**: ${d.summary || '(accepted)'}`);
        }
        if (superseded.length > 0) {
          lines.push('', '## Superseded (DO NOT USE)');
          for (const d of superseded) {
            lines.push(`- ~~${d.id} - ${d.title}~~ -> replaced by **${d.supersededBy ?? 'newer decision'}**`);
          }
        }
        lines.push('');

        if (openTasks.length > 0) {
          lines.push(`## Open Work (${openTasks.length})`);
          for (const t of openTasks.slice(0, 8)) {
            lines.push(`- [${t.column}] **${t.title}** (${t.priority}, @${t.assignee})`);
          }
          lines.push('');
        }

        if (activeSessions.length > 0) {
          lines.push(`## Active Sibling Sessions (${activeSessions.length})`);
          for (const s of activeSessions) {
            lines.push(
              `- **${s.title}** (${s.harness}, ${s.status}${s.branchReason ? `, ${s.branchReason}` : ''}) - synced r${s.lastSyncedRevision}/${config.revision}`,
            );
          }
          lines.push('');
        }

        if (recentQa.length > 0) {
          lines.push('## Recent Q&A');
          for (const qa of recentQa) {
            lines.push(`- **Q:** ${qa.prompt}`, `  **A:** ${qa.response.replace(/\s+/g, ' ').slice(0, 220)}`);
          }
          lines.push('');
        }

        const content = `${lines.join('\n')}\n`;
        const written: string[] = [];
        // P1 #15: Skip redundant writes when content on disk already matches byte-for-byte.
        if (existingMirror !== content) {
          assertActive();
          await atomicWriteFile(boardMirror, content);
          written.push(boardMirror);
        }
        this.lastMirrorRevisionByBoard.set(slug, config.revision);

        // P2 #14: Give workspace-wide `.contextdeck/LIVE_CONTEXT.md` a persistent deck-level owner.
        // Never fall through to overwrite on lookup failure.
        const deckDefaultSlug = await this.getDeckLevelDefaultBoardSlug().catch(() => null);
        if (deckDefaultSlug !== null && deckDefaultSlug === slug) {
          const workspaceMirror = await assertExactContainedPath(
            this.deckDir,
            path.join(this.deckDir, 'LIVE_CONTEXT.md'),
            { label: 'workspace LIVE_CONTEXT.md' },
          );
          const existingWsMirror = await readFileStrict(workspaceMirror);
          if (existingWsMirror !== content) {
            assertActive();
            await atomicWriteFile(workspaceMirror, content);
            written.push(workspaceMirror);
          }
        }

        // P1 #2 / P2 #14: Only mirror into an external project when explicitly bound for this workspace
        // in `~/.contextdeck/bindings.yaml`, namespaced by workspace fingerprint inside `.contextdeck/`.
        try {
          const trusted = await resolveTrustedProjectRoot({
            deckDir: this.deckDir,
            workspaceProjectRoot: this.projectRoot,
            boardSlug: slug,
            boardProjectPath: config.projectPath,
            requireBinding: true,
            env: options.env ?? this.runtimeEnv,
            homeDir: options.homeDir ?? this.runtimeHomeDir,
          });
          const canonicalDeck = await canonicalizePath(this.deckDir);
          const candidateDeck = path.join(trusted.projectRoot, CONTEXTDECK_DIR_NAME);
          const realCandidateDeck = await canonicalizePath(candidateDeck);
          if (trusted.source === 'binding' && realCandidateDeck !== canonicalDeck && !readLocalProject(trusted.projectRoot, { env: options.env ?? this.runtimeEnv, homeDir: options.homeDir ?? this.runtimeHomeDir })?.zeroFootprint) {
            const deckStat = await fs.lstat(candidateDeck).catch(() => null);
            if (deckStat && deckStat.isDirectory() && !deckStat.isSymbolicLink()) {
              const projDeckDir = await assertExactContainedPath(trusted.projectRoot, candidateDeck, {
                label: 'bound project .contextdeck',
              });
              // This destination carries its own ignore rule, independent of the bound project's
              // repository policy. Imported .runtime never grants credentials or signaling authority.
              const mirrorDir = await assertExactContainedPath(projDeckDir,
                path.join(projDeckDir, '.runtime', 'mirrors'), { label: 'external mirrors directory' });
              await fs.mkdir(mirrorDir, { recursive: true, mode: 0o700 });
              const ignorePath = await assertExactContainedPath(mirrorDir,
                path.join(mirrorDir, '.gitignore'), { label: 'external mirrors ignore policy' });
              if (!existsSync(ignorePath)) {
                await fs.writeFile(ignorePath, '*\n', { flag: 'wx', mode: 0o600 });
              } else if ((await fs.readFile(ignorePath, 'utf8')).trim() !== '*') {
                throw new SecurityError('External mirrors directory must ignore all generated content.');
              }
              const externalMirrorName = await this.getExternalMirrorFilename(slug);
              const projMirror = await assertExactContainedPath(
                projDeckDir,
                path.join(projDeckDir, externalMirrorName),
                { label: `bound project ${externalMirrorName}` },
              );
              const existingProjMirror = await readFileStrict(projMirror);
              if (existingProjMirror !== content) {
                assertActive();
                await atomicWriteFile(projMirror, content);
                written.push(projMirror);
              }
            } else if (options.strictExternal) {
              throw new ValidationError(
                `Bound project directory "${candidateDeck}" is missing or is not a regular directory.`,
              );
            }
          }
        } catch (err) {
          if (options.strictExternal) {
            throw err;
          }
          // Fail closed: never write mirrors to unbound or mismatched external projects.
        }

        return written;
      },
      this.deckDir,
    );
  }

  private async readDecisionById(slug: string, decisionId: string): Promise<Decision | null> {
    const validId = validateEntityId(decisionId, 'decisionId');
    const filePath = await this.safeBoardFilePath(slug, 'decisions', `${validId}.md`);
    const raw = await readFileStrict(filePath);
    if (raw === null) return null;
    let data: Record<string, unknown>;
    let body: string;
    try {
      ({ data, body } = parseFrontmatter<Record<string, unknown>>(raw));
    } catch (err) {
      throw new CorruptDataError(
        `Corrupt frontmatter in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const parsed = DecisionSchema.safeParse({ ...data, rationale: body });
    if (!parsed.success) {
      throw new CorruptDataError(
        `Invalid decision schema in ${filePath}: ${formatZodError(parsed.error)}`,
      );
    }
    return parsed.data;
  }

  private async readTaskById(slug: string, taskId: string): Promise<Task | null> {
    const validId = validateEntityId(taskId, 'taskId');
    const filePath = await this.safeBoardFilePath(slug, 'tasks', `${validId}.md`);
    const raw = await readFileStrict(filePath);
    if (raw === null) return null;
    let data: Record<string, unknown>;
    let body: string;
    try {
      ({ data, body } = parseFrontmatter<Record<string, unknown>>(raw));
    } catch (err) {
      throw new CorruptDataError(
        `Corrupt frontmatter in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const parsed = TaskSchema.safeParse({ ...data, description: body });
    if (!parsed.success) {
      throw new CorruptDataError(
        `Invalid task schema in ${filePath}: ${formatZodError(parsed.error)}`,
      );
    }
    return parsed.data;
  }

  private async readDiagramById(slug: string, diagramId: string): Promise<Diagram | null> {
    const validId = validateEntityId(diagramId, 'diagramId');
    const dir = await this.safeBoardFilePath(slug, 'diagrams');
    const metaPath = await assertExactContainedPath(dir, path.join(dir, `${validId}.meta.yaml`), {
      label: `diagram meta ${validId}`,
    });
    const meta = await readYamlStrict<Record<string, unknown>>(metaPath);
    if (!meta) return null;
    const ext = meta.kind === 'excalidraw' ? '.excalidraw' : '.mmd';
    const contentPath = await assertExactContainedPath(dir, path.join(dir, `${validId}${ext}`), {
      label: `diagram content ${validId}${ext}`,
    });
    const content = (await readFileStrict(contentPath)) ?? '';
    const parsed = DiagramSchema.safeParse({ ...meta, content });
    if (!parsed.success) {
      throw new CorruptDataError(
        `Invalid diagram schema in ${metaPath}: ${formatZodError(parsed.error)}`,
      );
    }
    if (parsed.data.id !== validId) {
      throw new SecurityError(
        `Diagram metadata "${metaPath}" declares mismatched id "${parsed.data.id}" (expected "${validId}").`,
      );
    }
    return parsed.data;
  }

  private async readMediaById(
    slug: string,
    mediaId: string,
    options: { loadContent?: boolean } = {},
  ): Promise<MediaArtifact | null> {
    const { loadContent = true } = options;
    const validId = validateEntityId(mediaId, 'mediaId');
    const dir = await this.safeBoardFilePath(slug, 'media');
    const metaPath = await assertExactContainedPath(dir, path.join(dir, `${validId}.meta.yaml`), {
      label: `media meta ${validId}`,
    });
    const meta = await readYamlStrict<Record<string, unknown>>(metaPath);
    if (!meta) return null;
    let content = typeof meta.content === 'string' ? meta.content : undefined;
    if (
      loadContent &&
      !content &&
      typeof meta.filePath === 'string' &&
      (meta.kind === 'doc' || meta.kind === 'html' || meta.kind === 'json')
    ) {
      const contentPath = await assertExactContainedPath(dir, path.join(dir, meta.filePath), {
        label: `media content ${meta.filePath}`,
      });
      content = (await readFileStrict(contentPath)) ?? undefined;
    }
    const parsed = MediaArtifactSchema.safeParse({ ...meta, content });
    if (!parsed.success) {
      throw new CorruptDataError(
        `Invalid media schema in ${metaPath}: ${formatZodError(parsed.error)}`,
      );
    }
    if (parsed.data.id !== validId) {
      throw new SecurityError(
        `Media metadata "${metaPath}" declares mismatched id "${parsed.data.id}" (expected "${validId}").`,
      );
    }
    return parsed.data;
  }

  private async readQuizById(slug: string, quizId: string): Promise<Quiz | null> {
    const validId = validateEntityId(quizId, 'quizId');
    const quizPath = await this.safeBoardFilePath(slug, 'quizzes', `${validId}.quiz.json`);
    const raw = await readFileStrict(quizPath);
    if (raw === null) return null;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      throw new CorruptDataError(
        `Corrupt quiz JSON at ${quizPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const quizParsed = QuizSchema.safeParse(parsedJson);
    if (!quizParsed.success) {
      throw new CorruptDataError(
        `Invalid quiz schema in ${quizPath}: ${formatZodError(quizParsed.error)}`,
      );
    }
    return quizParsed.data;
  }

  private async listJobsRaw(
    slug: string,
    filter?: { status?: RefreshJobStatus; artifactType?: RefreshJobArtifactType },
  ): Promise<RefreshJob[]> {
    const dir = await this.safeBoardFilePath(slug, 'jobs');
    const files = await listFilesStrict(dir, '.yaml');
    const out: RefreshJob[] = [];
    for (const file of files) {
      const filePath = await assertContainedPath(dir, path.join(dir, file), { label: `job ${file}` });
      const parsed = await readYamlStrict(filePath, RefreshJobSchema);
      if (!parsed) continue;
      if (filter?.status && parsed.status !== filter.status) continue;
      if (filter?.artifactType && parsed.artifactType !== filter.artifactType) continue;
      out.push(parsed);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  public async listJobs(
    boardSlug?: string,
    filter?: { status?: RefreshJobStatus; artifactType?: RefreshJobArtifactType },
  ): Promise<PublicRefreshJob[]> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const jobs = await this.listJobsRaw(slug, filter);
    return redactJobsLeases(jobs);
  }

  private async readJobById(slug: string, jobId: string): Promise<RefreshJob | null> {
    const validId = validateEntityId(jobId, 'jobId');
    const jobPath = await this.safeBoardFilePath(slug, 'jobs', `${validId}.yaml`);
    return readYamlStrict(jobPath, RefreshJobSchema);
  }

  public async getJob(boardSlug: string | undefined, jobId: string): Promise<PublicRefreshJob | null> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const job = await this.readJobById(slug, jobId);
    return job ? redactJobLease(job) : null;
  }

  /**
   * Lightweight loader for `cdeck worker` handlers: reads ONLY the board config, brief,
   * decisions, and the single target artifact — never sessions, full event logs, or drift (H4, H13).
   */
  public async getWorkerJobContext(
    boardSlug: string | undefined,
    job: Pick<RefreshJob, 'artifactType' | 'artifactId'>,
  ): Promise<{
    config: BoardConfig;
    brief: string;
    decisions: Decision[];
    artifact: Diagram | MediaArtifact | Quiz | null;
  }> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const briefPath = await this.safeBoardFilePath(slug, 'brief.md');
    const [config, briefRaw, decisions, artifact] = await Promise.all([
      this.readBoardConfig(slug),
      readFileStrict(briefPath),
      this.listDecisions(slug),
      job.artifactType === 'diagram'
        ? this.readDiagramById(slug, job.artifactId)
        : job.artifactType === 'media'
          ? this.readMediaById(slug, job.artifactId, { loadContent: true })
          : this.readQuizById(slug, job.artifactId),
    ]);
    return {
      config,
      brief: briefRaw ?? '',
      decisions,
      artifact,
    };
  }

  private async txnJournalExists(txnPath: string): Promise<boolean> {
    try {
      await fs.access(txnPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }
      throw err;
    }
  }

  private async readSnapshotOnce(slug: string): Promise<BoardSnapshot> {
    const config = await this.readBoardConfig(slug);
    const briefPath = await this.safeBoardFilePath(slug, 'brief.md');
    const brief = (await readFileStrict(briefPath)) ?? '';

    const [
      briefDepth,
      sessions,
      decisions,
      tasks,
      diagrams,
      media,
      quizzes,
      annotations,
      backfillJobs,
      jobs,
      events,
    ] = await Promise.all([
      this.readBriefDepth(slug),
      this.listSessions(slug),
      this.listDecisions(slug),
      this.listTasks(slug),
      this.listDiagrams(slug),
      this.listMedia(slug),
      this.listQuizzes(slug),
      this.listAnnotations(slug),
      this.listBackfillJobs(slug),
      this.listJobs(slug),
      this.readEvents(slug, config.revision),
    ]);

    const drift = computeDriftReport({
      config,
      sessions,
      decisions,
      tasks,
      diagrams,
      media,
      quizzes,
      events,
    });

    for (const notice of drift.staleArtifacts) {
      const item = notice.artifactType === 'diagram' ? diagrams.find(a => a.id === notice.artifactId) : notice.artifactType === 'media' ? media.find(a => a.id === notice.artifactId) : notice.artifactType === 'quiz' ? quizzes.find(a => a.id === notice.artifactId) : undefined;
      if (item) notice.evaluationId = evaluateArtifactCoverage(item, decisions).identity;
    }
    return {
      config,
      brief,
      briefDepth,
      sessions,
      decisions,
      tasks,
      diagrams,
      media,
      quizzes,
      annotations,
      backfillJobs,
      jobs,
      events,
      drift,
    };
  }

  private async readContextPackSnapshotOnce(
    validSlug: string,
    options: {
      maxRecentEvents?: number;
      skipCorruptSessions?: boolean;
      onCorruptSession?: (filePath: string, message: string) => void;
    } = {},
  ): Promise<BoardSnapshot> {
    const config = await this.readBoardConfig(validSlug);
    const briefPath = await this.safeBoardFilePath(validSlug, 'brief.md');
    const brief = (await readFileStrict(briefPath)) ?? '';
    const skipCorrupt = Boolean(options.skipCorruptSessions);

    const loadLightweightSessions = async (): Promise<Session[]> => {
      const rawAll = await this.listAllRawSessions({
        skipCorrupt,
        onCorrupt: (filePath, err) => {
          options.onCorruptSession?.(
            filePath,
            err instanceof Error ? err.message : String(err),
          );
        },
      });
      const matching = rawAll.filter((s) => s.board === validSlug);
      return Promise.all(
        matching.map(async (raw) => {
          let cursor: SessionCursor | null = null;
          try {
            cursor = await this.readSessionCursor(raw.id);
          } catch (err) {
            if (skipCorrupt && err instanceof CorruptDataError) {
              options.onCorruptSession?.(
                path.join(this.cursorsDir, `${raw.id}.json`),
                err.message,
              );
            } else {
              throw err;
            }
          }
          return this.hydrateSession(raw, validSlug, cursor);
        }),
      );
    };

    const [sessions, decisions, tasks, diagrams, media, quizzes, jobs, events] = await Promise.all([
      loadLightweightSessions(),
      this.listDecisions(validSlug),
      this.listTasks(validSlug),
      this.listDiagrams(validSlug, { loadContent: false }),
      this.listMedia(validSlug, { loadContent: false }),
      this.listQuizzes(validSlug),
      this.listJobs(validSlug),
      this.readRecentEvents(validSlug, options.maxRecentEvents ?? 16, config.revision),
    ]);

    const drift = {
      ...computeDriftReport({
        config,
        sessions: [], // H7: Omit O(S x E) per-session drift computation for hook startup packs
        decisions,
        tasks,
        diagrams,
        media,
        quizzes,
        events: [],
      }),
      // R2-5: Signal that per-session drift was intentionally omitted so formatters do not claim "synced"
      sessionDriftComputed: false,
    };

    return {
      config,
      brief,
      briefDepth: [],
      sessions,
      decisions,
      tasks,
      diagrams,
      media,
      quizzes,
      annotations: [],
      backfillJobs: [],
      jobs,
      events,
      drift,
    };
  }

  /**
   * Lightweight consistent snapshot reader tailored for hook startup Context Packs (H7, R2-3, R2-5):
   * - Skips loading media file contents (`loadContent: false`) and diagram bodies (`loadContent: false`).
   * - Reads only the recent tail of `events.jsonl` via reverse-chunk scanning (`readRecentEvents`).
   * - Computes stale artifacts accurately while omitting O(sessions x events) per-session drift scans
   *   (marking `drift.sessionDriftComputed = false` so formatters omit sync claims).
   * - Verifies transaction journal absence + unchanged board revision before/after reading (matching
   *   `getSnapshot()`), retrying with bounded backoff and falling back to a bounded locked read so
   *   uncommitted/torn content is never returned (R2-3).
   * - Optionally skips and reports single corrupt session files (N3).
   */
  public async readContextPackSnapshot(
    slug: string,
    options: {
      maxRecentEvents?: number;
      skipCorruptSessions?: boolean;
      onCorruptSession?: (filePath: string, message: string) => void;
      maxWaitMs?: number;
    } = {},
  ): Promise<BoardSnapshot> {
    const validSlug = validateBoardSlug(slug);
    const txnPath = path.join(this.runtimeDir, TXN_FILENAME);
    const maxRetries = 4;
    const deadlineAt =
      options.maxWaitMs !== undefined ? Date.now() + Math.max(0, options.maxWaitMs) : undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const txnBefore = await this.txnJournalExists(txnPath);
      if (txnBefore) {
        if (attempt < maxRetries) {
          const waitMs = 15 * (attempt + 1);
          if (deadlineAt !== undefined && Date.now() + waitMs >= deadlineAt) {
            break;
          }
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        break;
      }

      const snapshot = await this.readContextPackSnapshotOnce(validSlug, options);
      // Same R5-1 ordering as getSnapshot(): check txn.json BEFORE re-reading board.yaml
      const txnAfter = await this.txnJournalExists(txnPath);
      if (!txnAfter) {
        const configAfter = await this.readBoardConfig(validSlug);
        if (configAfter.id === snapshot.config.id && configAfter.revision === snapshot.config.revision) {
          return snapshot;
        }
      }

      if (attempt < maxRetries) {
        const waitMs = 15 * (attempt + 1);
        if (deadlineAt !== undefined && Date.now() + waitMs >= deadlineAt) {
          break;
        }
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }

    const remainingLockWaitMs =
      deadlineAt !== undefined ? Math.max(10, deadlineAt - Date.now()) : undefined;
    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        // C12: withWorkspaceLock's acquire-time txn recovery (B1) guarantees no pending txn.json inside the lock.
        assertActive();
        return this.readContextPackSnapshotOnce(validSlug, options);
      },
      this.deckDir,
      remainingLockWaitMs !== undefined ? { maxWaitMs: remainingLockWaitMs } : {},
    );
  }

  /**
   * Consistent snapshot reader (E1 + D1 + R3-7):
   * treats any in-flight `.runtime/txn.json` (checked at start and end of each attempt)
   * or revision mismatch as unstable and retries with short backoff; when retries are
   * exhausted, acquires the workspace lock (running recovery if needed) and reads once
   * under the lock. Never returns an unverified snapshot.
   */
  public async getSnapshot(boardSlug?: string): Promise<BoardSnapshot> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const txnPath = path.join(this.runtimeDir, TXN_FILENAME);
    const maxRetries = 4;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const txnBefore = await this.txnJournalExists(txnPath);
      if (txnBefore) {
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
          continue;
        }
        break;
      }

      const snapshot = await this.readSnapshotOnce(slug);
      // Order matters (R5-1): writer commits in strict order
      //   txn.json create -> entity renames -> events -> board.yaml commit -> txn.json remove.
      // Checking txnJournalExists BEFORE readBoardConfig prevents straddling a commit:
      // once the journal is observed absent, any overlapping commit has already updated
      // board.yaml, so the subsequent readBoardConfig is guaranteed to see the new revision
      // and force a retry.
      const txnAfter = await this.txnJournalExists(txnPath);
      if (!txnAfter) {
        const configAfter = await this.readBoardConfig(slug);
        if (configAfter.id === snapshot.config.id && configAfter.revision === snapshot.config.revision) {
          return snapshot;
        }
      }

      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
      }
    }

    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        assertActive();
        return this.readSnapshotOnce(slug);
      },
      this.deckDir,
    );
  }

  // ---------------------------------------------------------------------------
  // Unlocked internal mutation helpers (called inside mutate() — D1 no deadlock)
  // ---------------------------------------------------------------------------

  private async updateBriefUnlocked(
    tx: MutationContext,
    brief: string,
    options?: { baseRevision?: number },
    actorOverride?: Actor,
  ): Promise<{ revision: number; brief: string }> {
    const validated = parseStrict(
      UpdateBriefInputSchema.omit({ actor: true }),
      {
        brief,
        ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
      },
      'brief update',
    );
    const briefPath = await this.safeBoardFilePath(tx.slug, 'brief.md');
    const currentBrief = (await readFileStrict(briefPath)) ?? '';
    const committedRev = tx.initialConfig.revision;

    if (validated.baseRevision !== undefined) {
      const baseRev = validated.baseRevision;
      if (baseRev > committedRev) {
        throw new ConflictError(
          `Invalid baseRevision ${baseRev} exceeds current revision ${committedRev}.`,
          { currentRevision: committedRev, currentBrief, baseRevision: baseRev },
        );
      }
      if (baseRev < committedRev) {
        let events: BoardEvent[];
        try {
          events = await this.readEventsSince(tx.slug, baseRev, committedRev, { requireFile: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new ConflictError(
              `Brief conflict: event history is missing between revision ${baseRev} and ${committedRev}; cannot verify concurrent brief edits.`,
              {
                currentRevision: committedRev,
                currentBrief,
                baseRevision: baseRev,
                historyIncomplete: true,
              },
            );
          }
          throw err;
        }
        const coverage = checkEventRevisionCoverage(events, baseRev, committedRev);
        if (!coverage.complete) {
          throw new ConflictError(
            `Brief conflict: event history is incomplete between revision ${baseRev} and ${committedRev} (missing: ${coverage.missingRevisions.join(', ')}); cannot verify concurrent brief edits.`,
            {
              currentRevision: committedRev,
              currentBrief,
              baseRevision: baseRev,
              historyIncomplete: true,
              missingRevisions: coverage.missingRevisions,
            },
          );
        }
        const briefChangedSince = events.some(
          (ev) => ev.revision > baseRev && ev.kind === 'brief.updated',
        );
        if (briefChangedSince) {
          throw new ConflictError(
            `Brief conflict: brief was updated after revision ${baseRev} (current revision is ${committedRev}).`,
            { currentRevision: committedRev, currentBrief, baseRevision: baseRev },
          );
        }
      }
    }

    tx.stageFile(briefPath, validated.brief);
    const ev = tx.addEvent({
      kind: 'brief.updated',
      entityId: 'brief',
      summary: 'Updated living mental-model brief',
      actor: actorOverride,
    });
    return { revision: ev.revision, brief: validated.brief };
  }

  private async registerSessionUnlocked(
    tx: MutationContext,
    rawInput: {
      id?: string;
      title: string;
      harness?: string;
      externalRef?: string;
      parentSessionId?: string | null;
      relatedSessionIds?: string[];
      status?: SessionStatus;
      summary?: string;
      focusFiles?: string[];
      lastSyncedRevision?: number;
    },
    actorOverride?: Actor,
  ): Promise<Session> {
    const input = parseStrict(RegisterSessionInputSchema.omit({ actor: true }), rawInput, 'session');
    const effActor = actorOverride ?? tx.actor;
    const now = nowIso();
    await ensureDir(this.sessionsDir);

    // D11 / R3-2 / P1 #4 / P2 #11: Resolve BOTH externalRef (normalized by harness+nativeId) and explicit id under the lock
    // so conflicting identity assignments reject cleanly and we never silently rebind across boards.
    const requestedId = input.id ? validateEntityId(input.id, 'sessionId') : undefined;
    let existingByRef: (LegacySessionFile & { board: string }) | null = null;
    if (input.externalRef !== undefined) {
      const all = await this.listAllRawSessions();
      existingByRef =
        all.find((s) =>
          sameSessionExternalRef(
            s.externalRef,
            s.harness,
            input.externalRef,
            input.harness ?? effActor.harness,
          ),
        ) ?? null;
    }
    const existingById = requestedId ? await this.readWorkspaceSessionRaw(requestedId) : null;

    if (existingByRef && requestedId && existingByRef.id !== requestedId) {
      throw new ValidationError(
        `Session identity conflict: externalRef "${input.externalRef}" already belongs to session "${existingByRef.id}", which differs from requested id "${requestedId}".`,
      );
    }
    if (
      existingById &&
      input.externalRef !== undefined &&
      existingById.externalRef !== undefined &&
      !sameSessionExternalRef(
        existingById.externalRef,
        existingById.harness,
        input.externalRef,
        input.harness ?? existingById.harness,
      )
    ) {
      throw new ValidationError(
        `Session "${existingById.id}" already has externalRef "${existingById.externalRef}"; cannot reassign to "${input.externalRef}".`,
      );
    }

    const existing = existingByRef ?? existingById;
    if (existing && existing.board !== tx.slug) {
      throw new ConflictError(
        `Session "${existing.id}" is already bound to board "${existing.board}" and cannot be silently moved to "${tx.slug}". Use rebindSession to move a session between boards.`,
        { sessionId: existing.id, currentBoard: existing.board, targetBoard: tx.slug },
      );
    }
    const sessionPathExists = async (candidatePath: string): Promise<boolean> => {
      try {
        await fs.lstat(candidatePath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    };

    let id: string;
    if (existing) {
      id = existing.id;
    } else if (requestedId) {
      id = requestedId;
    } else {
      id = shortId('sess');
      while (await sessionPathExists(await this.safeSessionFilePath(id))) {
        id = shortId('sess');
      }
    }
    const filePath = await this.safeSessionFilePath(id);
    if (!existing && (await sessionPathExists(filePath))) {
      throw new ValidationError(`Session "${id}" already exists on disk.`);
    }
    const harness = input.harness ?? existing?.harness ?? effActor.harness ?? 'custom';
    const nextExternalRef = input.externalRef ?? existing?.externalRef;
    if (nextExternalRef !== undefined) {
      const explicitPrefix = parseSessionExternalRef(nextExternalRef);
      const normHarness = normalizeHarnessName(harness);
      if (explicitPrefix?.harness && normHarness && explicitPrefix.harness !== normHarness) {
        throw new ValidationError(
          `Session harness "${harness}" conflicts with externalRef prefix "${explicitPrefix.harness}:" on session "${id}".`,
        );
      }
    }

    const ev = tx.addEvent({
      kind: existing ? 'session.updated' : 'session.registered',
      entityId: id,
      summary: existing
        ? `Resumed ${harness} session "${input.title}"`
        : `Registered ${harness} session "${input.title}"`,
      actor: { ...effActor, harness, sessionId: id },
    });

    const meta = SessionMetadataSchema.parse({
      id,
      title: input.title,
      harness,
      ...(input.externalRef !== undefined
        ? { externalRef: input.externalRef }
        : existing?.externalRef !== undefined
          ? { externalRef: existing.externalRef }
          : {}),
      board: tx.slug,
      parentSessionId:
        input.parentSessionId !== undefined
          ? input.parentSessionId
          : (existing?.parentSessionId ?? null),
      relatedSessionIds: input.relatedSessionIds ?? existing?.relatedSessionIds ?? [],
      status: input.status ?? 'active',
      summary: input.summary !== undefined ? input.summary : (existing?.summary ?? ''),
      focusFiles: input.focusFiles ?? existing?.focusFiles ?? [],
      source: input.source ?? existing?.source ?? 'manual',
      ...(input.model !== undefined
        ? { model: input.model }
        : existing?.model !== undefined
          ? { model: existing.model }
          : {}),
      ...(input.branchReason !== undefined
        ? { branchReason: input.branchReason }
        : existing?.branchReason !== undefined
          ? { branchReason: existing.branchReason }
          : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    tx.stageFile(filePath, dumpYaml(meta));

    const existingCursor = await this.readSessionCursor(id);
    const existingRevForBoard = existingCursor?.syncedRevisions[tx.slug];
    const targetSyncedRevision =
      input.lastSyncedRevision !== undefined
        ? input.lastSyncedRevision
        : existingRevForBoard !== undefined
          ? existingRevForBoard
          : ev.revision;

    const nextCursor: SessionCursor = {
      sessionId: id,
      syncedRevisions: {
        ...(existingCursor?.syncedRevisions ?? {}),
        [tx.slug]: targetSyncedRevision,
      },
      lastActiveAt: now,
      ...(existingCursor?.lastCursorInjectAt
        ? { lastCursorInjectAt: existingCursor.lastCursorInjectAt }
        : {}),
    };

    tx.onAfterCommit(async () => {
      await this.writeSessionCursor(nextCursor);
    });

    return this.hydrateSession(meta, tx.slug, nextCursor);
  }

  private async updateSessionUnlocked(
    tx: MutationContext,
    sessionId: string,
    rawPatch: Record<string, unknown>,
    actorOverride?: Actor,
  ): Promise<Session> {
    validateEntityId(sessionId, 'sessionId');
    const patch = parseStrict(UpdateSessionPatchSchema.omit({ actor: true }), rawPatch, 'session patch');
    const effActor = actorOverride ?? tx.actor;
    const filePath = await this.safeSessionFilePath(sessionId);
    const existing = await this.readWorkspaceSessionRaw(sessionId);
    if (!existing) {
      throw new NotFoundError(`Session "${sessionId}" not found.`);
    }

    // Round 8 P1: Session updates through board `tx.slug` require either that the session currently
    // belongs to `tx.slug`, OR that `patch.board === tx.slug` (explicitly rebinding into `tx.slug`
    // via `rebindSession`). Rejects mutating a session on B through A (even with `board: B`).
    if (existing.board !== tx.slug && patch.board !== tx.slug) {
      throw new ConflictError(
        `Session "${sessionId}" belongs to board "${existing.board}", not "${tx.slug}".`,
        { sessionId, ownerBoard: existing.board, requestedBoard: tx.slug },
      );
    }
    if (patch.board !== undefined) {
      // Verify target board exists
      await this.readBoardConfig(patch.board);
    }

    const nextBoard = patch.board ?? existing.board;

    // R4-1 / Round 2 P2 #2 / Round 3 P2 / Round 7 P2: externalRef is a unique hook identity across normalized (harness, nativeId).
    // Check both externalRef additions AND harness-only PATCHes on sessions that already hold an externalRef!
    const nextHarness = patch.harness ?? existing.harness;
    const nextExternalRef = patch.externalRef ?? existing.externalRef;
    if (nextExternalRef !== undefined) {
      const explicitPrefix = parseSessionExternalRef(nextExternalRef);
      const normNextHarness = normalizeHarnessName(nextHarness);
      if (
        explicitPrefix?.harness &&
        normNextHarness &&
        explicitPrefix.harness !== normNextHarness
      ) {
        throw new ValidationError(
          `Session harness "${nextHarness}" conflicts with externalRef prefix "${explicitPrefix.harness}:" on session "${existing.id}".`,
        );
      }
    }
    if (patch.externalRef !== undefined) {
      const isSameRef =
        existing.externalRef !== undefined &&
        sameSessionExternalRef(existing.externalRef, existing.harness, patch.externalRef, nextHarness);
      if (existing.externalRef !== undefined && !isSameRef) {
        throw new ValidationError(
          `Session "${existing.id}" already has externalRef "${existing.externalRef}"; cannot reassign to "${patch.externalRef}".`,
        );
      }
    }
    if (
      nextExternalRef !== undefined &&
      (patch.externalRef !== undefined || patch.harness !== undefined)
    ) {
      const all = await this.listAllRawSessions();
      const owner = all.find(
        (s) =>
          s.id !== existing.id &&
          sameSessionExternalRef(s.externalRef, s.harness, nextExternalRef, nextHarness),
      );
      if (owner) {
        throw new ValidationError(
          `Session identity conflict: externalRef "${nextExternalRef}" (${nextHarness}) already belongs to session "${owner.id}".`,
        );
      }
    }

    // D7 / D11: Metadata updates NEVER move syncedRevisions cursor
    const updatedMeta = SessionMetadataSchema.parse({
      id: existing.id,
      title: patch.title !== undefined ? patch.title : existing.title,
      harness: patch.harness !== undefined ? patch.harness : existing.harness,
      ...(patch.externalRef !== undefined
        ? { externalRef: patch.externalRef }
        : existing.externalRef !== undefined
          ? { externalRef: existing.externalRef }
          : {}),
      board: nextBoard,
      parentSessionId:
        patch.parentSessionId !== undefined ? patch.parentSessionId : existing.parentSessionId,
      relatedSessionIds:
        patch.relatedSessionIds !== undefined
          ? patch.relatedSessionIds
          : existing.relatedSessionIds,
      status: patch.status !== undefined ? patch.status : existing.status,
      summary: patch.summary !== undefined ? patch.summary : existing.summary,
      focusFiles: patch.focusFiles !== undefined ? patch.focusFiles : existing.focusFiles,
      source: patch.source !== undefined ? patch.source : (existing.source ?? 'manual'),
      ...(patch.model !== undefined
        ? { model: patch.model }
        : existing.model !== undefined
          ? { model: existing.model }
          : {}),
      ...(patch.branchReason !== undefined
        ? { branchReason: patch.branchReason }
        : existing.branchReason !== undefined
          ? { branchReason: existing.branchReason }
          : {}),
      createdAt: existing.createdAt,
      updatedAt: nowIso(),
    });

    tx.stageFile(filePath, dumpYaml(updatedMeta));
    tx.addEvent({
      kind: 'session.updated',
      entityId: updatedMeta.id,
      summary: `Updated session "${updatedMeta.title}" (${updatedMeta.status})`,
      actor: { ...effActor, harness: updatedMeta.harness, sessionId: updatedMeta.id },
    });

    const cursor = await this.readSessionCursor(updatedMeta.id);
    return this.hydrateSession(updatedMeta, nextBoard, cursor);
  }

  private async applySupersessionUnlocked(
    tx: MutationContext,
    supersedingId: string,
    targetId: string,
    now: string,
    expectedTargetVersion: number | undefined,
    inMemoryExisting?: Decision[],
  ): Promise<Decision | undefined> {
    validateEntityId(targetId, 'supersedes');
    if (targetId === supersedingId) {
      throw new ValidationError(`Decision "${supersedingId}" cannot supersede itself.`);
    }

    const loadDecision = async (id: string): Promise<Decision | undefined> =>
      inMemoryExisting
        ? inMemoryExisting.find((d) => d.id === id)
        : ((await this.readDecisionById(tx.slug, id)) ?? undefined);

    // Reject supersession cycles (e.g. A -> B -> A)
    const visited = new Set<string>([supersedingId]);
    let cursorId: string | null | undefined = targetId;
    while (cursorId) {
      if (visited.has(cursorId)) {
        throw new ValidationError(
          `Supersession cycle detected: decision "${supersedingId}" cannot supersede "${targetId}".`,
        );
      }
      visited.add(cursorId);
      const node = await loadDecision(cursorId);
      cursorId = node?.supersedes ?? null;
    }

    const oldDecision = await loadDecision(targetId);
    if (!oldDecision) throw new ConflictError(`Superseded decision ${targetId} no longer exists.`);
    if (oldDecision.status === 'rejected') throw new ConflictError('Rejected decisions cannot be superseded.');

    if (oldDecision.supersededBy && oldDecision.supersededBy !== supersedingId) {
      throw new ValidationError(
        `Decision ${targetId} is already superseded by ${oldDecision.supersededBy}; supersede ${oldDecision.supersededBy} instead.`,
      );
    }

    if (expectedTargetVersion === undefined || (oldDecision.version ?? 1) !== expectedTargetVersion) {
      throw new ConflictError('Supersession target changed or was not observed. Reload before acceptance.');
    }

    const statusBeforeSupersede =
      oldDecision.status === 'superseded'
        ? oldDecision.statusBeforeSupersede
        : oldDecision.status;

    const updatedOld: Decision = DecisionSchema.parse({
      ...oldDecision,
      version: (oldDecision.version ?? 1) + 1,
      status: 'superseded',
      supersededBy: supersedingId,
      ...(statusBeforeSupersede !== undefined ? { statusBeforeSupersede } : {}),
      updatedAt: now,
    });
    const oldPath = await this.safeBoardFilePath(tx.slug, 'decisions', `${updatedOld.id}.md`);
    const { rationale: oldRat, ...oldFm } = updatedOld;
    tx.stageFile(oldPath, stringifyFrontmatter(oldFm, oldRat));
    if (inMemoryExisting) {
      const idx = inMemoryExisting.findIndex((d) => d.id === updatedOld.id);
      if (idx >= 0) inMemoryExisting[idx] = updatedOld;
    }
    return oldDecision;
  }

  private async recordDecisionUnlocked(
    tx: MutationContext,
    rawInput: {
      id?: string;
      title: string;
      status?: DecisionStatus;
      supersedes?: string | null;
      expectedSupersedesVersion?: number;
      sessionId?: string | null;
      tags?: string[];
      summary?: string;
      rationale?: string;
    },
    actorOverride?: Actor,
    inMemoryExisting?: Decision[],
    capture?: { provenance: CaptureProvenance; conflictsWith?: string[] },
  ): Promise<Decision> {
    const input = parseStrict(RecordDecisionInputSchema.omit({ actor: true }), rawInput, 'decision');
    const effActor = actorOverride ?? tx.actor;
    const decisionsDir = await this.safeBoardFilePath(tx.slug, 'decisions');

    let id: string;
    let isNewSequential = false;
    if (input.id) {
      id = validateEntityId(input.id, 'decisionId');
      if (await this.readDecisionById(tx.slug, id) || inMemoryExisting?.some(d => d.id === id)) {
        throw new ConflictError(`Decision ${id} already exists. Use a versioned correction.`);
      }
    } else {
      isNewSequential = true;
      const diskFiles = await listFilesStrict(decisionsDir, '.md');
      const allIds = [
        ...(inMemoryExisting ? inMemoryExisting.map((d) => d.id) : []),
        ...diskFiles.map((f) => f.replace(/\.md$/, '')),
      ];
      id = nextSequentialId('dec', allIds);
      while (existsSync(path.join(decisionsDir, `${id}.md`))) {
        allIds.push(id);
        id = nextSequentialId('dec', allIds);
      }
    }

    const now = nowIso();
    const sessionId = input.sessionId ?? effActor.sessionId ?? null;
    const decision = DecisionSchema.parse({
      id,
      title: input.title,
      ...(capture ?? {}),
      status: input.status ?? 'accepted',
      supersedes: input.supersedes ?? null,
      supersededBy: null,
      sessionId,
      tags: input.tags ?? [],
      summary: input.summary ?? '',
      rationale: input.rationale ?? '',
      createdAt: now,
      updatedAt: now,
    });

    let oldDecision: Decision | undefined;
    if (decision.status === 'accepted' && decision.supersedes) {
      oldDecision = await this.applySupersessionUnlocked(
        tx,
        decision.id,
        decision.supersedes,
        now,
        input.expectedSupersedesVersion,
        inMemoryExisting,
      );
    }

    const decPath = await this.safeBoardFilePath(tx.slug, 'decisions', `${decision.id}.md`);
    const { rationale, ...frontmatter } = decision;
    tx.stageFile(decPath, stringifyFrontmatter(frontmatter, rationale), {
      noClobber: true,
    });

    if (inMemoryExisting) {
      inMemoryExisting.push(decision);
    }

    const eventActor: Actor = sessionId ? { ...effActor, sessionId } : effActor;
    tx.addEvent({
      kind: oldDecision ? 'decision.superseded' : 'decision.recorded',
      entityId: decision.id,
      summary: decision.supersedes
        ? `Recorded ${decision.id} ("${decision.title}"), superseding ${decision.supersedes}`
        : `Recorded ${decision.id} ("${decision.title}")`,
      actor: eventActor,
      details: {
        undo: { before: oldDecision ? [oldDecision] : [], after: [decision, ...(oldDecision ? [{ ...oldDecision, status: 'superseded', supersededBy: decision.id, version: (oldDecision.version ?? 1) + 1 }] : [])] },
        ...(oldDecision ? { supersedes: decision.supersedes } : {}),
        before: oldDecision
          ? {
              id: oldDecision.id,
              status: oldDecision.status,
              title: oldDecision.title,
              summary: oldDecision.summary,
            }
          : null,
        after: {
          id: decision.id,
          status: decision.status,
          title: decision.title,
          summary: decision.summary,
        },
      },
    });

    return decision;
  }

  private async upsertTaskUnlocked(
    tx: MutationContext,
    rawInput: {
      id?: string;
      title: string;
      column?: TaskColumn;
      priority?: TaskPriority;
      assignee?: string;
      linkedSessionIds?: string[];
      linkedDecisionIds?: string[];
      tags?: string[];
      description?: string;
    },
    actorOverride?: Actor,
    inMemoryExisting?: Task[],
  ): Promise<Task> {
    const input = parseStrict(UpsertTaskInputSchema.omit({ actor: true }), rawInput, 'task');
    const effActor = actorOverride ?? tx.actor;
    const existing = input.id
      ? inMemoryExisting
        ? inMemoryExisting.find((t) => t.id === input.id)
        : ((await this.readTaskById(tx.slug, input.id)) ?? undefined)
      : undefined;
    const tasksDir = await this.safeBoardFilePath(tx.slug, 'tasks');
    const now = nowIso();

    let id: string;
    let isNewSequential = false;
    if (existing) {
      id = existing.id;
    } else if (input.id) {
      id = validateEntityId(input.id, 'taskId');
    } else {
      isNewSequential = true;
      const diskFiles = await listFilesStrict(tasksDir, '.md');
      const allIds = [
        ...(inMemoryExisting ? inMemoryExisting.map((t) => t.id) : []),
        ...diskFiles.map((f) => f.replace(/\.md$/, '')),
      ];
      id = nextSequentialId('task', allIds);
      while (existsSync(path.join(tasksDir, `${id}.md`))) {
        allIds.push(id);
        id = nextSequentialId('task', allIds);
      }
    }

    const task = TaskSchema.parse({
      id,
      title: input.title,
      column: input.column ?? existing?.column ?? 'backlog',
      priority: input.priority ?? existing?.priority ?? 'medium',
      assignee: input.assignee ?? existing?.assignee ?? 'unassigned',
      linkedSessionIds:
        input.linkedSessionIds ??
        existing?.linkedSessionIds ??
        (effActor.sessionId ? [effActor.sessionId] : []),
      linkedDecisionIds: input.linkedDecisionIds ?? existing?.linkedDecisionIds ?? [],
      tags: input.tags ?? existing?.tags ?? [],
      description: input.description ?? existing?.description ?? '',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const taskPath = await this.safeBoardFilePath(tx.slug, 'tasks', `${task.id}.md`);
    const { description, ...frontmatter } = task;
    tx.stageFile(taskPath, stringifyFrontmatter(frontmatter, description), {
      noClobber: isNewSequential,
    });

    if (inMemoryExisting) {
      const idx = inMemoryExisting.findIndex((t) => t.id === task.id);
      if (idx >= 0) inMemoryExisting[idx] = task;
      else inMemoryExisting.push(task);
    }

    tx.addEvent({
      kind: existing ? 'task.updated' : 'task.created',
      entityId: task.id,
      summary: existing
        ? `Updated ${task.id} ("${task.title}") → ${task.column}`
        : `Created ${task.id} ("${task.title}") in ${task.column}`,
      actor: effActor,
      details: {
        before: existing ? { column: existing.column, title: existing.title } : null,
        after: { column: task.column, title: task.title },
      },
    });

    return task;
  }

  private static sha256Hex(value: string): string {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
  }

  private static hashFileSha256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  private static getStoredLeaseHash(job: RefreshJob): string | null {
    if (job.leaseTokenHash) return job.leaseTokenHash;
    // R2-4 read-compat: accept legacy job files that stored a raw leaseToken without a hash
    if (job.leaseToken) return ContextDeckStore.sha256Hex(job.leaseToken);
    return null;
  }

  private static verifyLeaseToken(job: RefreshJob, presentedToken: string): string | null {
    const storedHash = ContextDeckStore.getStoredLeaseHash(job);
    if (!storedHash || !presentedToken) return null;
    const presentedHash = ContextDeckStore.sha256Hex(presentedToken);
    const a = Buffer.from(storedHash, 'hex');
    const b = Buffer.from(presentedHash, 'hex');
    if (a.length !== b.length || a.length !== 32) return null;
    return crypto.timingSafeEqual(a, b) ? storedHash : null;
  }

  private static computeClaimFingerprintFromHash(leaseTokenHash: string): string {
    return leaseTokenHash.slice(0, 16);
  }

  private static serializeJobForDisk(job: RefreshJob): string {
    // R2-4: Never write raw leaseToken to git-trackable board YAML; persist only leaseTokenHash.
    const { leaseToken: _omitted, ...diskJob } = job;
    return dumpYaml(diskJob);
  }

  private async validateActiveJobClaim(
    slug: string,
    jobId: string | undefined,
    leaseToken: string | undefined,
    artifactType: RefreshJobArtifactType,
    artifactId: string,
    nowMs: number,
  ): Promise<{ job: RefreshJob; claimFingerprint: string } | null> {
    if (!jobId) {
      if (leaseToken !== undefined) {
        throw new ValidationError('leaseToken can only be supplied together with jobId.');
      }
      return null;
    }
    if (!leaseToken) {
      throw new ValidationError(`Refresh job write for "${jobId}" requires an active leaseToken.`);
    }
    const job = await this.readJobById(slug, jobId);
    if (!job) {
      throw new NotFoundError(`Refresh job "${jobId}" not found on board "${slug}".`);
    }
    if (job.artifactType !== artifactType || job.artifactId !== artifactId) {
      throw new ValidationError(
        `Refresh job "${jobId}" targets ${job.artifactType}/${job.artifactId}, not ${artifactType}/${artifactId}.`,
      );
    }
    if (job.status !== 'claimed' || !ContextDeckStore.getStoredLeaseHash(job)) {
      throw new ConflictError(
        `Refresh job "${jobId}" is not actively claimed (status: ${job.status}).`,
      );
    }
    const verifiedHash = ContextDeckStore.verifyLeaseToken(job, leaseToken);
    if (!verifiedHash) {
      throw new ConflictError(`Invalid lease token for refresh job "${jobId}".`);
    }
    if (job.leaseExpiresAt && Date.parse(job.leaseExpiresAt) <= nowMs) {
      throw new ConflictError(`Lease for refresh job "${jobId}" has expired.`);
    }
    if (job.contextDigest && job.contextDigest !== ContextDeckStore.computeAcceptedDecisionDigest(await this.listDecisions(slug))) throw new ConflictError('Decisions changed during refresh. Queue a new evaluation.');
    return {
      job,
      claimFingerprint: ContextDeckStore.computeClaimFingerprintFromHash(verifiedHash),
    };
  }

  private async upsertDiagramUnlocked(
    tx: MutationContext,
    rawInput: {
      id?: string;
      title: string;
      kind?: DiagramKind;
      content: string;
      description?: string;
      basedOnDecisions?: string[];
      sessionId?: string | null;
      jobId?: string;
      leaseToken?: string;
      expectedVersion?: number;
      expectedCreatedAt?: string;
      expectedDecisionIds?: string[];
      expectedContentHash?: string;
      expectedDecisionDigest?: string;
      requireExisting?: boolean;
      note?: string;
      now?: Date;
    },
    actorOverride?: Actor,
  ): Promise<Diagram> {
    const { now: nowOpt, ...schemaInput } = rawInput;
    const input = parseStrict(UpsertDiagramInputSchema.omit({ actor: true }), schemaInput, 'diagram');
    const effActor = actorOverride ?? tx.actor;
    const existing = input.id ? ((await this.readDiagramById(tx.slug, input.id)) ?? undefined) : undefined;
    const nowDate = nowOpt ?? new Date();
    const now = nowDate.toISOString();

    if (input.requireExisting && !existing) {
      throw new NotFoundError(
        `Diagram "${input.id ?? '(unknown)'}" no longer exists on board "${tx.slug}" and cannot be updated.`,
      );
    }
    if (input.expectedVersion !== undefined) {
      if (!existing) {
        throw new NotFoundError(
          `Diagram "${input.id ?? '(unknown)'}" no longer exists on board "${tx.slug}".`,
        );
      }
      if (existing.version !== input.expectedVersion) {
        throw new ConflictError(
          `Diagram "${existing.id}" changed from expected version v${input.expectedVersion} to v${existing.version}.`,
          {
            artifactId: existing.id,
            expectedVersion: input.expectedVersion,
            currentVersion: existing.version,
            currentContent: existing.content,
          },
        );
      }
    }
    if (input.expectedCreatedAt !== undefined) {
      if (!existing) {
        throw new NotFoundError(
          `Diagram "${input.id ?? '(unknown)'}" no longer exists on board "${tx.slug}".`,
        );
      }
      if (existing.createdAt !== input.expectedCreatedAt) {
        throw new ConflictError(
          `Diagram "${existing.id}" was replaced concurrently (createdAt changed from ${input.expectedCreatedAt} to ${existing.createdAt}).`,
          { artifactId: existing.id, expectedCreatedAt: input.expectedCreatedAt, currentCreatedAt: existing.createdAt },
        );
      }
    }
    if (input.expectedContentHash !== undefined) {
      if (!existing) {
        throw new NotFoundError(
          `Diagram "${input.id ?? '(unknown)'}" no longer exists on board "${tx.slug}".`,
        );
      }
      const actualHash = ContextDeckStore.sha256Hex(existing.content);
      if (actualHash !== input.expectedContentHash) {
        throw new ConflictError(
          `Diagram "${existing.id}" content changed before refresh commit (recreated or modified concurrently).`,
          { artifactId: existing.id, expectedContentHash: input.expectedContentHash, currentContentHash: actualHash },
        );
      }
    }
    if (input.expectedDecisionIds !== undefined || input.expectedDecisionDigest !== undefined) {
      const allDecisions = await this.listDecisions(tx.slug);
      if (input.expectedDecisionIds !== undefined) {
        const currentAccepted = allDecisions
          .filter((d) => d.status === 'accepted')
          .map((d) => d.id)
          .sort();
        const expectedSorted = [...input.expectedDecisionIds].sort();
        if (
          currentAccepted.length !== expectedSorted.length ||
          currentAccepted.some((idVal, idx) => idVal !== expectedSorted[idx])
        ) {
          throw new ConflictError(
            `Governing accepted decisions changed on board "${tx.slug}" while generating diagram update.`,
            { expectedDecisionIds: expectedSorted, currentDecisionIds: currentAccepted },
          );
        }
      }
      if (input.expectedDecisionDigest !== undefined) {
        const actualDigest = ContextDeckStore.computeAcceptedDecisionDigest(allDecisions);
        if (actualDigest !== input.expectedDecisionDigest) {
          throw new ConflictError(
            `Governing accepted decision substance changed on board "${tx.slug}" while generating diagram update.`,
            { expectedDecisionDigest: input.expectedDecisionDigest, currentDecisionDigest: actualDigest },
          );
        }
      }
    }

    const kind = input.kind ?? existing?.kind ?? 'mermaid';
    const id = existing?.id ?? input.id ?? `diag_${slugify(input.title)}_${shortId('x').slice(2, 6)}`;
    validateEntityId(id, 'diagramId');

    const activeClaim = await this.validateActiveJobClaim(
      tx.slug,
      input.jobId,
      input.leaseToken,
      'diagram',
      id,
      nowDate.getTime(),
    );
    if (activeClaim) {
      if (!existing) {
        throw new NotFoundError(
          `Diagram "${id}" no longer exists on board "${tx.slug}" and cannot be recreated by refresh job "${activeClaim.job.id}".`,
        );
      }
      const expectedClaimVersion = activeClaim.job.claimedBaseVersion ?? activeClaim.job.baseVersion;
      if (existing.version !== expectedClaimVersion) {
        throw new ConflictError(
          `Diagram "${existing.id}" changed from claimed version v${expectedClaimVersion} to v${existing.version}; refusing stale refresh job publication.`,
          {
            artifactId: existing.id,
            jobId: activeClaim.job.id,
            expectedVersion: expectedClaimVersion,
            currentVersion: existing.version,
          },
        );
      }
      const expectedClaimHash = activeClaim.job.claimedContentHash ?? activeClaim.job.inputContentHash;
      if (expectedClaimHash) {
        const actualHash = ContextDeckStore.sha256Hex(existing.content);
        if (actualHash !== expectedClaimHash) {
          throw new ConflictError(
            `Diagram "${existing.id}" content changed after refresh job "${activeClaim.job.id}" claimed it.`,
            {
              artifactId: existing.id,
              jobId: activeClaim.job.id,
              expectedContentHash: expectedClaimHash,
              currentContentHash: actualHash,
            },
          );
        }
      }
      if (input.content.trim() === existing.content.trim()) {
        throw new ValidationError(
          'Cannot record refresh job version without changing diagram content.',
        );
      }
    }

    // H10: Attribute the event ONLY to the actual caller's sessionId (never existing.sessionId),
    // while keeping existing.sessionId preserved as diagram metadata.
    const actorSessionId = input.sessionId ?? effActor.sessionId ?? undefined;
    const diagramSessionId =
      input.sessionId !== undefined ? input.sessionId : (effActor.sessionId ?? existing?.sessionId ?? null);
    const eventActor: Actor = actorSessionId ? { ...effActor, sessionId: actorSessionId } : effActor;
    const nextVersion = existing ? existing.version + 1 : 1;
    const nextBasedOn = input.basedOnDecisions ?? existing?.basedOnDecisions ?? [];
    const ev = tx.addEvent({
      kind: existing ? 'diagram.updated' : 'diagram.created',
      entityId: id,
      summary: `${existing ? 'Updated' : 'Created'} ${kind} diagram "${input.title}" (v${nextVersion})`,
      actor: eventActor,
    });

    const versionEntry: ArtifactVersionEntry = ArtifactVersionEntrySchema.parse({
      version: nextVersion,
      updatedAt: now,
      boardRevision: ev.revision,
      actor: eventActor,
      basedOnDecisions: nextBasedOn,
      contentHash: ContextDeckStore.sha256Hex(input.content),
      ...(activeClaim
        ? { createdByJob: activeClaim.job.id, createdByClaim: activeClaim.claimFingerprint }
        : {}),
      ...(input.note ? { note: input.note } : {}),
    });

    const nextHistory = existing
      ? appendArtifactHistory(existing, versionEntry)
      : [versionEntry];

    const contentChanged = !existing || input.content !== existing.content;
    const nextConfirmations =
      existing && !contentChanged
        ? retainRelevantConfirmations(existing.confirmations, nextBasedOn)
        : {};

    const diagram = DiagramSchema.parse({
      id,
      title: input.title,
      kind,
      content: input.content,
      description: input.description ?? existing?.description ?? '',
      basedOnDecisions: nextBasedOn,
      version: nextVersion,
      history: nextHistory,
      confirmations: nextConfirmations,
      sessionId: diagramSessionId,
      boardRevisionAtUpdate: ev.revision,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    if (existing?.coverage) diagram.coverage = existing.coverage;
    if (activeClaim) diagram.coverage = evaluateArtifactCoverage(diagram, await this.listDecisions(tx.slug)).coverage;

    const ext = diagram.kind === 'excalidraw' ? '.excalidraw' : '.mmd';
    const { content, ...meta } = diagram;
    const contentPath = await this.safeBoardFilePath(tx.slug, 'diagrams', `${diagram.id}${ext}`);
    const metaPath = await this.safeBoardFilePath(tx.slug, 'diagrams', `${diagram.id}.meta.yaml`);
    tx.stageFile(contentPath, content);
    tx.stageFile(metaPath, dumpYaml(meta));

    return diagram;
  }

  private async updateMediaUnlocked(
    tx: MutationContext,
    mediaId: string,
    rawPatch: Record<string, unknown>,
    actorOverride?: Actor,
    stagedBinary?: { tmpPath: string; ext: string; mimeType?: string },
    nowOpt?: Date,
  ): Promise<MediaArtifact> {
    validateEntityId(mediaId, 'mediaId');
    const patch = parseStrict(UpdateMediaPatchSchema.omit({ actor: true }), rawPatch, 'media patch');
    const effActor = actorOverride ?? tx.actor;
    const nowDate = nowOpt ?? new Date();
    const now = nowDate.toISOString();

    const existing = await this.readMediaById(tx.slug, mediaId, { loadContent: true });
    if (!existing) {
      throw new NotFoundError(`Media artifact "${mediaId}" not found on board "${tx.slug}".`);
    }
    if (patch.expectedVersion !== undefined && existing.version !== patch.expectedVersion) {
      throw new ConflictError(
        `Media artifact "${existing.id}" changed from expected version v${patch.expectedVersion} to v${existing.version}.`,
        { artifactId: existing.id, expectedVersion: patch.expectedVersion, currentVersion: existing.version },
      );
    }
    if (patch.expectedCreatedAt !== undefined && existing.createdAt !== patch.expectedCreatedAt) {
      throw new ConflictError(
        `Media artifact "${existing.id}" was replaced concurrently (createdAt changed from ${patch.expectedCreatedAt} to ${existing.createdAt}).`,
        { artifactId: existing.id, expectedCreatedAt: patch.expectedCreatedAt, currentCreatedAt: existing.createdAt },
      );
    }
    if (patch.expectedContentHash !== undefined) {
      const actualHash =
        existing.content !== undefined
          ? ContextDeckStore.sha256Hex(existing.content)
          : existing.history.at(-1)?.contentHash;
      if (actualHash !== patch.expectedContentHash) {
        throw new ConflictError(
          `Media artifact "${existing.id}" content changed before refresh commit.`,
          { artifactId: existing.id, expectedContentHash: patch.expectedContentHash, currentContentHash: actualHash },
        );
      }
    }
    if (patch.expectedDecisionIds !== undefined || patch.expectedDecisionDigest !== undefined) {
      const allDecisions = await this.listDecisions(tx.slug);
      if (patch.expectedDecisionIds !== undefined) {
        const currentAccepted = allDecisions
          .filter((d) => d.status === 'accepted')
          .map((d) => d.id)
          .sort();
        const expectedSorted = [...patch.expectedDecisionIds].sort();
        if (
          currentAccepted.length !== expectedSorted.length ||
          currentAccepted.some((idVal, idx) => idVal !== expectedSorted[idx])
        ) {
          throw new ConflictError(
            `Governing accepted decisions changed on board "${tx.slug}" while generating media update.`,
            { expectedDecisionIds: expectedSorted, currentDecisionIds: currentAccepted },
          );
        }
      }
      if (patch.expectedDecisionDigest !== undefined) {
        const actualDigest = ContextDeckStore.computeAcceptedDecisionDigest(allDecisions);
        if (actualDigest !== patch.expectedDecisionDigest) {
          throw new ConflictError(
            `Governing accepted decision substance changed on board "${tx.slug}" while generating media update.`,
            { expectedDecisionDigest: patch.expectedDecisionDigest, currentDecisionDigest: actualDigest },
          );
        }
      }
    }

    const isTextMediaKind =
      existing.kind === 'doc' || existing.kind === 'html' || existing.kind === 'json';
    const MAX_INLINE_TEXT_MEDIA_BYTES = 512 * 1024;
    let stagedTextContent: string | undefined;
    let stagedContentHash: string | undefined;
    if (isTextMediaKind && stagedBinary) {
      const st = await fs.stat(stagedBinary.tmpPath);
      if (st.size <= MAX_INLINE_TEXT_MEDIA_BYTES) {
        stagedTextContent = await fs.readFile(stagedBinary.tmpPath, 'utf8');
        stagedContentHash = ContextDeckStore.sha256Hex(stagedTextContent);
      } else {
        stagedTextContent = undefined;
        stagedContentHash = await ContextDeckStore.hashFileSha256(stagedBinary.tmpPath);
      }
    }

    const existingContentHash =
      existing.content !== undefined
        ? ContextDeckStore.sha256Hex(existing.content)
        : existing.history.at(-1)?.contentHash;
    const nextContentHash =
      isTextMediaKind && stagedBinary
        ? stagedContentHash
        : patch.content !== undefined
          ? ContextDeckStore.sha256Hex(patch.content)
          : existingContentHash;

    const activeClaim = await this.validateActiveJobClaim(
      tx.slug,
      patch.jobId,
      patch.leaseToken,
      'media',
      existing.id,
      nowDate.getTime(),
    );
    if (activeClaim) {
      const expectedClaimVersion = activeClaim.job.claimedBaseVersion ?? activeClaim.job.baseVersion;
      if (existing.version !== expectedClaimVersion) {
        throw new ConflictError(
          `Media artifact "${existing.id}" changed from claimed version v${expectedClaimVersion} to v${existing.version}; refusing stale refresh job publication.`,
          {
            artifactId: existing.id,
            jobId: activeClaim.job.id,
            expectedVersion: expectedClaimVersion,
            currentVersion: existing.version,
          },
        );
      }
      const expectedClaimHash = activeClaim.job.claimedContentHash ?? activeClaim.job.inputContentHash;
      if (expectedClaimHash && existingContentHash && existingContentHash !== expectedClaimHash) {
        throw new ConflictError(
          `Media artifact "${existing.id}" content changed after refresh job "${activeClaim.job.id}" claimed it.`,
          {
            artifactId: existing.id,
            jobId: activeClaim.job.id,
            expectedContentHash: expectedClaimHash,
            currentContentHash: existingContentHash,
          },
        );
      }
      const hasNewBinary = Boolean(stagedBinary);
      const hasNewContent = patch.content !== undefined && patch.content !== existing.content;
      const hasNewTranscript =
        patch.transcript !== undefined && patch.transcript !== existing.transcript;
      const hasNewUrl =
        patch.externalUrl !== undefined && patch.externalUrl !== existing.externalUrl;
      if (existing.kind === 'video' || existing.kind === 'audio') {
        if (existing.filePath) {
          if (!hasNewBinary) {
            throw new ValidationError(
              'Cannot record refresh job version for file-backed video/audio without a new media file.',
            );
          }
        } else if (!hasNewBinary && !hasNewUrl) {
          throw new ValidationError(
            'Cannot record refresh job version for video/audio without a new media file or URL.',
          );
        }
      }
      if (isTextMediaKind) {
        const textContentChanged =
          (hasNewBinary || hasNewContent) &&
          (existingContentHash === undefined || nextContentHash !== existingContentHash);
        if (!textContentChanged) {
          throw new ValidationError(
            'Cannot record refresh job version for document/html/json without changed content or a new file.',
          );
        }
      }
      if (!hasNewBinary && !hasNewContent && !hasNewTranscript && !hasNewUrl) {
        throw new ValidationError(
          'Cannot record refresh job version without updated media content or file.',
        );
      }
    }

    const nextVersion = existing.version + 1;
    const mediaDir = await this.safeBoardFilePath(tx.slug, 'media');
    let nextFilePath = existing.filePath;
    let nextMimeType = stagedBinary?.mimeType ?? existing.mimeType;

    // D19: Immutable versioned media files `<id>.v<N>.<ext>` (keep previous versions on disk!)
    if (stagedBinary) {
      nextFilePath = `${existing.id}.v${nextVersion}${stagedBinary.ext}`;
      const finalFilePath = await assertExactContainedPath(
        mediaDir,
        path.join(mediaDir, nextFilePath),
        { label: `media file "${nextFilePath}"` },
      );
      if (existsSync(finalFilePath)) {
        throw new ConflictError(`Immutable media version "${nextFilePath}" already exists.`);
      }
      tx.stagePreStagedFile(stagedBinary.tmpPath, finalFilePath);
    } else if (
      patch.content !== undefined &&
      isTextMediaKind
    ) {
      const ext = existing.kind === 'html' ? '.html' : existing.kind === 'json' ? '.json' : '.md';
      nextFilePath = `${existing.id}.v${nextVersion}${ext}`;
      const targetContentPath = await assertExactContainedPath(
        mediaDir,
        path.join(mediaDir, nextFilePath),
        { label: `media file "${nextFilePath}"` },
      );
      if (existsSync(targetContentPath)) {
        throw new ConflictError(`Immutable media version "${nextFilePath}" already exists.`);
      }
      tx.stageFile(targetContentPath, patch.content);
    }

    const nextBasedOn = patch.basedOnDecisions ?? existing.basedOnDecisions;
    const ev = tx.addEvent({
      kind: 'media.updated',
      entityId: existing.id,
      summary: `Updated ${existing.kind} artifact "${patch.title ?? existing.title}" (v${nextVersion})`,
      actor: effActor,
    });

    const versionEntry: ArtifactVersionEntry = ArtifactVersionEntrySchema.parse({
      version: nextVersion,
      updatedAt: now,
      boardRevision: ev.revision,
      actor: effActor,
      basedOnDecisions: nextBasedOn,
      ...(nextFilePath ? { filePath: nextFilePath } : {}),
      ...(nextContentHash !== undefined ? { contentHash: nextContentHash } : {}),
      ...(activeClaim
        ? { createdByJob: activeClaim.job.id, createdByClaim: activeClaim.claimFingerprint }
        : {}),
      ...(patch.note ? { note: patch.note } : {}),
    });

    const nextHistory = appendArtifactHistory(existing, versionEntry);
    const substantiveChange =
      Boolean(stagedBinary) ||
      patch.content !== undefined ||
      patch.transcript !== undefined ||
      patch.externalUrl !== undefined;

    const nextContent =
      isTextMediaKind && stagedBinary
        ? stagedTextContent
        : patch.content !== undefined
          ? patch.content
          : existing.content;

    const updated = MediaArtifactSchema.parse({
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      content: nextContent,
      ...(patch.transcript !== undefined ? { transcript: patch.transcript } : {}),
      ...(patch.chapters !== undefined ? { chapters: patch.chapters } : {}),
      ...(patch.durationSec !== undefined ? { durationSec: patch.durationSec } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.basedOnDecisions !== undefined ? { basedOnDecisions: patch.basedOnDecisions } : {}),
      ...(patch.externalUrl !== undefined ? { externalUrl: patch.externalUrl } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
      id: existing.id,
      mimeType: nextMimeType,
      filePath: nextFilePath,
      version: nextVersion,
      history: nextHistory,
      confirmations: substantiveChange
        ? {}
        : retainRelevantConfirmations(existing.confirmations, nextBasedOn),
      createdAt: existing.createdAt,
      boardRevisionAtUpdate: ev.revision,
      updatedAt: now,
    });

    if (activeClaim) updated.coverage = evaluateArtifactCoverage(updated, await this.listDecisions(tx.slug)).coverage;

    const metaPath = await assertExactContainedPath(
      mediaDir,
      path.join(mediaDir, `${updated.id}.meta.yaml`),
      { label: `media meta for "${updated.id}"` },
    );
    const { content: _inlineContent, ...metaOnly } = updated;
    tx.stageFile(metaPath, dumpYaml(updated.filePath ? metaOnly : updated));

    return updated;
  }

  private async createQuizUnlocked(
    tx: MutationContext,
    rawInput: {
      id?: string;
      title: string;
      topic?: string;
      description?: string;
      questions: QuizQuestion[];
      basedOnDecisions?: string[];
      sessionId?: string | null;
    },
    actorOverride?: Actor,
  ): Promise<Quiz> {
    const input = parseStrict(CreateQuizInputSchema.omit({ actor: true }), rawInput, 'quiz');
    const effActor = actorOverride ?? tx.actor;
    const id = input.id ? validateEntityId(input.id, 'quizId') : shortId('quiz');
    const sessionId = input.sessionId ?? effActor.sessionId ?? null;
    const eventActor: Actor = sessionId ? { ...effActor, sessionId } : effActor;

    const ev = tx.addEvent({
      kind: 'quiz.created',
      entityId: id,
      summary: `Created knowledge check quiz "${input.title}" (${input.questions.length} questions)`,
      actor: eventActor,
    });

    const now = nowIso();
    const basedOnDecisions = input.basedOnDecisions ?? [];
    const versionEntry = ArtifactVersionEntrySchema.parse({
      version: 1,
      updatedAt: now,
      boardRevision: ev.revision,
      actor: eventActor,
      basedOnDecisions,
    });

    const quiz = QuizSchema.parse({
      id,
      title: input.title,
      topic: input.topic ?? '',
      description: input.description ?? '',
      questions: input.questions,
      attempts: [],
      basedOnDecisions,
      version: 1,
      history: [versionEntry],
      confirmations: {},
      sessionId,
      boardRevisionAtUpdate: ev.revision,
      createdAt: now,
      updatedAt: now,
    });

    const quizPath = await this.safeBoardFilePath(tx.slug, 'quizzes', `${quiz.id}.quiz.json`);
    tx.stageFile(quizPath, `${JSON.stringify(quiz, null, 2)}\n`);
    return quiz;
  }

  // ---------------------------------------------------------------------------
  // Public mutation API (thin wrappers over mutate())
  // ---------------------------------------------------------------------------

  public async updateBrief(
    boardSlug: string | undefined,
    brief: string,
    actor: Actor = DEFAULT_ACTOR,
    options?: { baseRevision?: number },
  ): Promise<{ revision: number; brief: string }> {
    return this.mutate(boardSlug, actor, (tx) => this.updateBriefUnlocked(tx, brief, options));
  }

  public async registerSession(
    boardSlug: string | undefined,
    input: {
      id?: string;
      title: string;
      harness?: string;
      externalRef?: string;
      parentSessionId?: string | null;
      relatedSessionIds?: string[];
      status?: SessionStatus;
      summary?: string;
      focusFiles?: string[];
      source?: 'manual' | 'discovered';
      model?: string;
      branchReason?: string;
      lastSyncedRevision?: number;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Session> {
    let targetBoard = boardSlug;
    // H9: When board is omitted and an existing session matches externalRef/id, keep its bound board
    if (targetBoard === undefined || targetBoard === '') {
      let existing: { board?: string } | null = null;
      if (input.externalRef) {
        existing = await this.findSessionByExternalRef(input.externalRef);
      }
      if (!existing && input.id) {
        existing = await this.readSessionRawAcrossWorkspace(input.id);
      }
      if (existing?.board) targetBoard = existing.board;
    }
    return this.mutate(targetBoard, actor, (tx) => this.registerSessionUnlocked(tx, input));
  }

  /** Lifecycle presence never establishes delivery or human-input authority. */
  public async observeSessionLifecycle(board: string, input: { harness: string; externalRef: string; title: string }): Promise<void> {
    await this.mutate(board, { type: 'agent', harness: input.harness }, async tx => {
      const sessions = await this.listAllRawSessions();
      const existing = sessions.find(s => s.externalRef === input.externalRef && s.harness === input.harness);
      if (!existing) {
        const registration = { ...input, source: 'discovered' as const, lastSyncedRevision: 0 };
        await this.registerSessionUnlocked(tx, registration);
        return;
      }
      if (existing.board !== tx.slug) throw new ConflictError('Lifecycle session was rebound to another board. Re-enroll explicitly before routing here.');
      if (existing.status === 'idle' || existing.status === 'paused') await this.updateSessionUnlocked(tx, existing.id, { status: 'active' });
      const cursor = await this.readSessionCursor(existing.id);
      tx.onAfterCommit(() => this.writeSessionCursor({ sessionId: existing.id, syncedRevisions: cursor?.syncedRevisions ?? {}, lastActiveAt: nowIso(), ...(cursor?.lastCursorInjectAt ? { lastCursorInjectAt: cursor.lastCursorInjectAt } : {}) }));
    });
  }

  /** Reconcile observed native ancestry without registering sessions or moving cursors. */
  public async reconcileSessionLineage(board: string, input: { childRef: string; parentRef: string | null; relationship: 'root' | 'fork' | 'subagent' }): Promise<'linked' | 'root' | 'pending'> {
    return this.mutate(board, { type: 'agent', harness: 'codex' }, async tx => {
      if (!input.childRef.startsWith('codex:enrolled:') || (input.parentRef !== null && !input.parentRef.startsWith('codex:enrolled:')) || (input.relationship === 'root') !== (input.parentRef === null)) throw new ValidationError('Invalid enrolled lineage references.');
      const sessions = await this.listAllRawSessions();
      const child = sessions.find(s => s.harness === 'codex' && s.externalRef === input.childRef);
      const parent = input.parentRef ? sessions.find(s => s.harness === 'codex' && s.externalRef === input.parentRef) : null;
      if (!child || (input.parentRef && !parent)) return 'pending';
      if (child.board !== tx.slug || (parent && parent.board !== tx.slug)) throw new ConflictError('Lineage sessions no longer belong to the enrolled board.');
      if (!parent) {
        if (child.parentSessionId) throw new ConflictError('Observed root conflicts with an existing parent link.');
        return 'root';
      }
      if (child.parentSessionId && child.parentSessionId !== parent.id) throw new ConflictError('Observed ancestry conflicts with the existing parent link. Review it without overwriting.');
      const seen = new Set([child.id]);
      let ancestor: typeof parent | undefined = parent;
      while (ancestor) {
        if (seen.has(ancestor.id)) throw new ConflictError('Observed ancestry would create a session cycle.');
        seen.add(ancestor.id);
        if (!ancestor.parentSessionId) break;
        ancestor = sessions.find(s => s.id === ancestor!.parentSessionId);
        if (!ancestor || ancestor.board !== tx.slug) throw new ConflictError('Existing ancestry is missing or crosses boards.');
      }
      if (child.parentSessionId === parent.id) return 'linked';
      await this.updateSessionUnlocked(tx, child.id, { parentSessionId: parent.id, branchReason: input.relationship === 'fork' ? 'Codex fork from verified enrolled thread' : 'Codex subagent of verified enrolled thread' });
      return 'linked';
    });
  }

  public async updateSession(
    boardSlug: string | undefined,
    sessionId: string,
    patch: Partial<
      Pick<
        Session,
        | 'title'
        | 'harness'
        | 'externalRef'
        | 'board'
        | 'parentSessionId'
        | 'relatedSessionIds'
        | 'status'
        | 'summary'
        | 'focusFiles'
        | 'source'
        | 'model'
        | 'branchReason'
      >
    >,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Session> {
    let targetBoard = boardSlug;
    if (!targetBoard) {
      const existing = await this.readSessionRawAcrossWorkspace(sessionId);
      if (existing) targetBoard = existing.board;
    }
    return this.mutate(targetBoard, actor, (tx) =>
      this.updateSessionUnlocked(tx, sessionId, patch as Record<string, unknown>),
    );
  }

  /**
   * Rebind a workspace session to a different board (AC6.4).
   * Preserves per-board sync cursors in `.runtime/cursors/<id>.json`.
   */
  public async rebindSession(
    sessionId: string,
    targetBoardSlug: string,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Session> {
    validateEntityId(sessionId, 'sessionId');
    const validBoard = validateBoardSlug(targetBoardSlug);
    return this.mutate(validBoard, actor, (tx) =>
      this.updateSessionUnlocked(tx, sessionId, { board: validBoard }),
    );
  }

  /**
   * Advance a session's sync cursor for a board (D7, D11).
   * Writes ONLY `<deck>/.runtime/cursors/<id>.json` (never dirties git-tracked files).
   */
  public async syncSession(
    boardSlug: string | undefined,
    sessionId: string,
    options?: {
      ackRevision?: number;
      maxDigestLines?: number;
      stampCursorThrottle?: boolean;
      maxWaitMs?: number;
    },
  ): Promise<
    SessionDigestResult & {
      session: Session;
      currentRevision: number;
      ackRevision: number;
    }
  > {
    validateEntityId(sessionId, 'sessionId');
    const validatedOpts = parseStrict(
      SyncSessionInputSchema,
      options?.ackRevision !== undefined ? { ackRevision: options.ackRevision } : {},
      'syncSession options',
    );
    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        await this.migrateLegacySessionsUnlocked(assertActive);
        const existing = await this.readWorkspaceSessionRaw(sessionId);
        if (!existing) {
          throw new NotFoundError(`Session "${sessionId}" not found.`);
        }

        const slug = boardSlug ? validateBoardSlug(boardSlug) : validateBoardSlug(existing.board);
        const config = await this.readBoardConfig(slug);
        await this.validateBoardAccess(slug, config);
        const existingCursor = await this.readSessionCursor(existing.id);

        const currentRevision = config.revision;
        const prevSynced =
          existingCursor?.syncedRevisions[slug] ??
          (slug === existing.board ? (existing.lastSyncedRevision ?? 0) : 0);
        const requestedAck =
          validatedOpts.ackRevision !== undefined
            ? Math.min(validatedOpts.ackRevision, currentRevision)
            : currentRevision;
        const ackRevision = Math.max(prevSynced, requestedAck);

        let tailEvents: BoardEvent[] = [];
        if (ackRevision > prevSynced) {
          try {
            tailEvents = await this.readEventsSince(slug, prevSynced, ackRevision, {
              requireFile: true,
            });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              throw new ConflictError(
                `Cannot advance session "${existing.id}" sync cursor from r${prevSynced} to r${ackRevision}: events.jsonl is missing.`,
                {
                  sessionId: existing.id,
                  prevSynced,
                  requestedAck: ackRevision,
                  currentRevision,
                  historyIncomplete: true,
                },
              );
            }
            throw err;
          }
          const coverage = checkEventRevisionCoverage(tailEvents, prevSynced, ackRevision);
          if (!coverage.complete) {
            throw new ConflictError(
              `Cannot advance session "${existing.id}" sync cursor from r${prevSynced} to r${ackRevision}: event history is incomplete (missing revisions: ${coverage.missingRevisions.join(', ')}).`,
              {
                sessionId: existing.id,
                prevSynced,
                requestedAck: ackRevision,
                currentRevision,
                historyIncomplete: true,
                missingRevisions: coverage.missingRevisions,
              },
            );
          }
        }
        const digestResult = buildSessionDriftDigest({
          sessionId: existing.id,
          lastSyncedRevision: prevSynced,
          currentRevision: ackRevision,
          events: tailEvents,
          maxLines: options?.maxDigestLines,
        });

        const now = nowIso();
        const nextCursor: SessionCursor = {
          sessionId: existing.id,
          syncedRevisions: {
            ...(existingCursor?.syncedRevisions ?? {}),
            [slug]: ackRevision,
          },
          lastActiveAt: now,
          ...(options?.stampCursorThrottle
            ? { lastCursorInjectAt: now }
            : existingCursor?.lastCursorInjectAt
              ? { lastCursorInjectAt: existingCursor.lastCursorInjectAt }
              : {}),
        };

        assertActive();
        await this.writeSessionCursor(nextCursor);

        return {
          session: this.hydrateSession(existing, slug, nextCursor),
          currentRevision,
          ackRevision,
          ...digestResult,
        };
      },
      this.deckDir,
      options?.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : undefined,
    );
  }

  public async deleteSession(
    boardSlug: string | undefined,
    sessionId: string,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<void> {
    validateEntityId(sessionId, 'sessionId');
    let targetBoard = boardSlug;
    if (!targetBoard) {
      const existing = await this.readSessionRawAcrossWorkspace(sessionId);
      if (existing) targetBoard = existing.board;
    }
    await this.mutate(targetBoard, actor, async (tx) => {
      const filePath = await this.safeSessionFilePath(sessionId);
      tx.stageDelete(filePath);
      tx.addEvent({
        kind: 'session.deleted',
        entityId: sessionId,
        summary: `Removed session ${sessionId}`,
      });
      tx.onAfterCommit(async () => {
        await this.deleteSessionCursor(sessionId);
      });
    });
  }

  /**
   * Internal unlocked cursor merge helper — caller MUST already hold the workspace lock (R2-2).
   * Monotonically merges `syncedRevisions[board]` with `max()`, preserves all other boards,
   * and preserves the newer `lastActiveAt` and `lastCursorInjectAt`.
   */
  private async commitHookDeliveryUnlocked(ack: HookDeliveryAck): Promise<SessionCursor> {
    const validId = validateEntityId(ack.sessionId, 'sessionId');
    const validBoard = validateBoardSlug(ack.boardSlug);
    const nowStr = ack.now ?? nowIso();

    const existingCursor = await this.readSessionCursor(validId);
    const prevSynced = existingCursor?.syncedRevisions[validBoard] ?? 0;
    const lastActiveAt =
      existingCursor?.lastActiveAt && existingCursor.lastActiveAt > nowStr
        ? existingCursor.lastActiveAt
        : nowStr;
    const existingInjectAt = existingCursor?.lastCursorInjectAt;
    const nextInjectAt = ack.stampCursorThrottle
      ? existingInjectAt && existingInjectAt > nowStr
        ? existingInjectAt
        : nowStr
      : existingInjectAt;

    const nextCursor: SessionCursor = {
      sessionId: validId,
      syncedRevisions: {
        ...(existingCursor?.syncedRevisions ?? {}),
        [validBoard]: Math.max(prevSynced, ack.revision),
      },
      lastActiveAt,
      ...(nextInjectAt ? { lastCursorInjectAt: nextInjectAt } : {}),
    };
    await this.writeSessionCursor(nextCursor);
    return nextCursor;
  }

  /**
   * Commit a hook delivery cursor acknowledgement AFTER stdout has been flushed (D12, R2-2).
   * Acquires the workspace lock bounded by `maxWaitMs` and monotonically merges `.runtime/cursors/<sessionId>.json`
   * so concurrent hooks / `syncSession` never rewind revisions, drop other boards, or lose `lastCursorInjectAt`.
   * On `LockTimeoutError`, skips the ack and returns `null` (duplicate next turn is acceptable per D12; loss/rewind is not).
   */
  public async commitHookDelivery(
    ack: HookDeliveryAck,
    options: { maxWaitMs?: number } = {},
  ): Promise<SessionCursor | null> {
    const maxWaitMs = options.maxWaitMs ?? 800;
    try {
      return await withWorkspaceLock(
        this.runtimeDir,
        async (assertActive) => {
          assertActive();
          return this.commitHookDeliveryUnlocked(ack);
        },
        this.deckDir,
        { maxWaitMs },
      );
    } catch (err) {
      if (err instanceof LockTimeoutError) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Hook helper for SessionStart / sessionStart (AC5.1-AC5.4, D11, D12, D15, H7, N3):
   * - Holds the workspace lock ONLY for session metadata upsert (never during snapshot reads).
   * - Deduplicates by `externalRef`; never stores raw prompt text; routes new sessions via board `paths` globs.
   * - Builds the startup pack from lightweight lock-free `readContextPackSnapshot` (H7).
   * - Does NOT bump `board.yaml` revision or churn `events.jsonl`.
   * - When `deferCursorCommit` is true, returns `pendingAck` without advancing the cursor yet so the
   *   caller can flush stdout first and then call `commitHookDelivery(pendingAck)` (at-least-once).
   */
  public async upsertHookSession(params: {
    externalRef: string;
    harness: string;
    defaultTitle: string;
    /** An enrolled profile binds delivery to this board, independently of cwd routing. */
    board?: string;
    cwd?: string;
    maxWaitMs?: number;
    deferCursorCommit?: boolean;
    onCorruptSession?: (filePath: string, message: string) => void;
  }): Promise<{
    session: Session;
    boardSlug: string;
    snapshot: BoardSnapshot;
    created: boolean;
    pendingAck: HookDeliveryAck;
  }> {
    const maxWaitMs = params.maxWaitMs ?? 800;
    const now = nowIso();
    const onCorrupt = (filePath: string, err: unknown) => {
      params.onCorruptSession?.(filePath, err instanceof Error ? err.message : String(err));
    };

    const { meta, boardSlug, created } = await withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        await this.migrateLegacySessionsUnlocked(assertActive, { skipCorrupt: true, onCorrupt });
        const boards = await this.listBoards();
        if (boards.length === 0) {
          throw new NotFoundError('No ContextDeck boards exist in this workspace.');
        }
        const defaultBoard = await this.getDefaultBoardSlug();
        const existingBoardsSet = new Set(boards.map((b) => b.slug));
        if (params.board && !existingBoardsSet.has(params.board)) throw new NotFoundError('The enrolled delivery board no longer exists.');

        const allRaw = await this.listAllRawSessions({ skipCorrupt: true, onCorrupt });
        const existing = allRaw.find((s) =>
          sameSessionExternalRef(s.externalRef, s.harness, params.externalRef, params.harness),
        );

        let nextMeta: SessionMetadata;
        let wasCreated = false;
        let resolvedBoardSlug: string;

        if (existing) {
          resolvedBoardSlug = params.board ?? (existingBoardsSet.has(existing.board)
            ? existing.board
            : routeBoardForCwd(boards, params.cwd, this.projectRoot, defaultBoard));
          nextMeta = SessionMetadataSchema.parse({
            id: existing.id,
            title: existing.title,
            harness: existing.harness,
            ...(existing.externalRef !== undefined ? { externalRef: existing.externalRef } : {}),
            board: resolvedBoardSlug,
            parentSessionId: existing.parentSessionId,
            relatedSessionIds: existing.relatedSessionIds,
            status: existing.status === 'idle' || existing.status === 'paused' ? 'active' : existing.status,
            summary: existing.summary,
            focusFiles: existing.focusFiles,
            source: existing.source ?? 'manual',
            ...(existing.model !== undefined ? { model: existing.model } : {}),
            ...(existing.branchReason !== undefined ? { branchReason: existing.branchReason } : {}),
            createdAt: existing.createdAt,
            updatedAt:
              existing.status === 'idle' ||
              existing.status === 'paused' ||
              resolvedBoardSlug !== existing.board
                ? now
                : existing.updatedAt,
          });
          // Only write metadata YAML if status or bound board actually changed (keeps git clean on resume)
          if (nextMeta.status !== existing.status || nextMeta.board !== existing.board) {
            await ensureDir(this.sessionsDir);
            const filePath = await this.safeSessionFilePath(nextMeta.id);
            assertActive();
            await atomicWriteFile(filePath, dumpYaml(nextMeta));
          }
        } else {
          wasCreated = true;
          resolvedBoardSlug = params.board ?? routeBoardForCwd(boards, params.cwd, this.projectRoot, defaultBoard);
          nextMeta = SessionMetadataSchema.parse({
            id: shortId('sess'),
            title: params.defaultTitle,
            harness: params.harness,
            externalRef: params.externalRef,
            board: resolvedBoardSlug,
            parentSessionId: null,
            relatedSessionIds: [],
            status: 'active',
            summary: '',
            focusFiles: [],
            createdAt: now,
            updatedAt: now,
          });
          await ensureDir(this.sessionsDir);
          const filePath = await this.safeSessionFilePath(nextMeta.id);
          assertActive();
          await atomicWriteFile(filePath, dumpYaml(nextMeta));
        }

        return { meta: nextMeta, boardSlug: resolvedBoardSlug, created: wasCreated };
      },
      this.deckDir,
      { maxWaitMs },
    );

    // H7 + R2-3: Build verified lightweight context pack OUTSIDE the workspace lock
    const [snapshot, existingCursor] = await Promise.all([
      this.readContextPackSnapshot(boardSlug, {
        skipCorruptSessions: true,
        onCorruptSession: params.onCorruptSession,
        maxWaitMs,
      }),
      this.readSessionCursor(meta.id),
    ]);

    const pendingAck: HookDeliveryAck = {
      sessionId: meta.id,
      boardSlug,
      revision: snapshot.config.revision,
      now,
    };

    let hydratedCursor = existingCursor;
    if (!params.deferCursorCommit) {
      const committed = await this.commitHookDelivery(pendingAck, { maxWaitMs });
      if (committed) {
        hydratedCursor = committed;
      }
    }

    return {
      session: this.hydrateSession(meta, boardSlug, hydratedCursor),
      boardSlug,
      snapshot,
      created,
      pendingAck,
    };
  }

  /**
   * Hook fast-path helper for UserPromptSubmit / postToolUse (AC5.2-AC5.4, D11, D12, H8, H11, N3):
   * 1. Lock-free read of session, board.yaml, cursor, and events tail; exits immediately with 'noop' if not behind.
   *    Fast-forwards the runtime cursor past self-authored / housekeeping events when behindBy === 0 (H8).
   * 2. Enforces optional throttleMs (Cursor 60s) without advancing cursor when throttled.
   * 3. Acquires bounded workspace lock (`maxWaitMs`, default 800ms) only when registering, reactivating, or emitting a digest.
   *    If the lock times out, throws LockTimeoutError and leaves the cursor unchanged.
   * 4. When `deferCursorCommit` is true, returns `pendingAck` WITHOUT writing the advanced cursor yet so the
   *    caller can write & drain stdout first and then call `commitHookDelivery(pendingAck)` (at-least-once).
   */
  public async checkAndSyncHookDrift(params: {
    externalRef: string;
    harness: string;
    defaultTitle: string;
    cwd?: string;
    throttleMs?: number;
    maxWaitMs?: number;
    maxDigestLines?: number;
    now?: Date;
    deferCursorCommit?: boolean;
    onCorruptSession?: (filePath: string, message: string) => void;
  }): Promise<{
    action: 'noop' | 'throttled' | 'registered_silent' | 'digest';
    session?: Session;
    boardConfig?: BoardConfig;
    digestResult?: SessionDigestResult;
    pendingAck?: HookDeliveryAck;
  }> {
    const maxWaitMs = params.maxWaitMs ?? 800;
    const nowDate = params.now ?? new Date();
    const nowMs = nowDate.getTime();
    const nowStr = nowDate.toISOString();
    const onCorrupt = (filePath: string, err: unknown) => {
      params.onCorruptSession?.(filePath, err instanceof Error ? err.message : String(err));
    };

    // --- Lock-free fast path (D12, H8, N3, H13) ---
    let cachedFastDigest: {
      sessionId: string;
      boardSlug: string;
      lastSynced: number;
      revision: number;
      result: SessionDigestResult;
    } | null = null;
    const fastMatch = (await this.listAllRawSessions({ skipCorrupt: true, onCorrupt })).find((s) =>
      sameSessionExternalRef(s.externalRef, s.harness, params.externalRef, params.harness),
    );
    if (fastMatch) {
      const boardSlug = fastMatch.board;
      const needsReactivate = fastMatch.status === 'idle' || fastMatch.status === 'paused';
      let config: BoardConfig | null = null;
      try {
        config = await this.readBoardConfig(boardSlug);
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
      if (config) {
        const cursor = await this.readSessionCursor(fastMatch.id);
        const lastSynced =
          cursor?.syncedRevisions[boardSlug] ?? fastMatch.lastSyncedRevision ?? 0;

        if (lastSynced >= config.revision) {
          if (!needsReactivate) {
            return { action: 'noop' };
          }
        } else {
          let tailEvents: BoardEvent[] | null = null;
          try {
            tailEvents = await this.readEventsSince(boardSlug, lastSynced, config.revision, {
              requireFile: true,
            });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              tailEvents = null;
            } else {
              throw err;
            }
          }
          const coverage =
            tailEvents !== null
              ? checkEventRevisionCoverage(tailEvents, lastSynced, config.revision)
              : { complete: false, missingRevisions: [] };
          if (!coverage.complete || tailEvents === null) {
            // P1 #5: Fail closed on missing/incomplete events.jsonl — NEVER advance hook cursor past missing history.
            if (!needsReactivate) {
              return { action: 'noop' };
            }
          } else {
            const fastDigest = buildSessionDriftDigest({
              sessionId: fastMatch.id,
              lastSyncedRevision: lastSynced,
              currentRevision: config.revision,
              events: tailEvents,
              maxLines: params.maxDigestLines,
            });
            cachedFastDigest = {
              sessionId: fastMatch.id,
              boardSlug,
              lastSynced,
              revision: config.revision,
              result: fastDigest,
            };

            if (fastDigest.behindBy === 0 || fastDigest.digest.length === 0) {
              // H8 + R2-2: Fast-forward runtime cursor via bounded locked commit (swallows lock timeout)
              await this.commitHookDelivery(
                {
                  sessionId: fastMatch.id,
                  boardSlug,
                  revision: config.revision,
                  stampCursorThrottle: false,
                  now: nowStr,
                },
                { maxWaitMs: Math.min(maxWaitMs, 250) },
              );
              if (!needsReactivate) {
                return { action: 'noop' };
              }
            } else if (params.throttleMs !== undefined && cursor?.lastCursorInjectAt) {
              const lastInjectMs = Date.parse(cursor.lastCursorInjectAt);
              if (Number.isFinite(lastInjectMs) && nowMs - lastInjectMs < params.throttleMs) {
                // D12: Never advance cursor when throttled
                if (!needsReactivate) {
                  return { action: 'throttled' };
                }
              }
            }
          }
        }
      }
    }

    // --- Locked commit path (only when registering a new session, reactivating, OR emitting a real digest) ---
    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        await this.migrateLegacySessionsUnlocked(assertActive, { skipCorrupt: true, onCorrupt });
        const boards = await this.listBoards();
        if (boards.length === 0) {
          throw new NotFoundError('No ContextDeck boards exist in this workspace.');
        }
        const defaultBoard = await this.getDefaultBoardSlug();
        const existingBoardsSet = new Set(boards.map((b) => b.slug));

        const allRaw = await this.listAllRawSessions({ skipCorrupt: true, onCorrupt });
        const existing = allRaw.find((s) =>
          sameSessionExternalRef(s.externalRef, s.harness, params.externalRef, params.harness),
        );

        if (!existing) {
          const boardSlug = routeBoardForCwd(boards, params.cwd, this.projectRoot, defaultBoard);
          const boardConfig = await this.readBoardConfig(boardSlug);
          const meta = SessionMetadataSchema.parse({
            id: shortId('sess'),
            title: params.defaultTitle,
            harness: params.harness,
            externalRef: params.externalRef,
            board: boardSlug,
            parentSessionId: null,
            relatedSessionIds: [],
            status: 'active',
            summary: '',
            focusFiles: [],
            createdAt: nowStr,
            updatedAt: nowStr,
          });
          await ensureDir(this.sessionsDir);
          const filePath = await this.safeSessionFilePath(meta.id);
          assertActive();
          await atomicWriteFile(filePath, dumpYaml(meta));

          const cursor: SessionCursor = {
            sessionId: meta.id,
            syncedRevisions: { [boardSlug]: boardConfig.revision },
            lastActiveAt: nowStr,
          };
          assertActive();
          await this.writeSessionCursor(cursor);

          return {
            action: 'registered_silent' as const,
            session: this.hydrateSession(meta, boardSlug, cursor),
            boardConfig,
          };
        }

        const boardSlug = existingBoardsSet.has(existing.board)
          ? existing.board
          : routeBoardForCwd(boards, params.cwd, this.projectRoot, defaultBoard);

        // H11: Activity via UserPromptSubmit / postToolUse restores idle/paused session back to active
        let activeExisting = existing;
        if (existing.status === 'idle' || existing.status === 'paused') {
          const reactivatedMeta = SessionMetadataSchema.parse({
            id: existing.id,
            title: existing.title,
            harness: existing.harness,
            ...(existing.externalRef !== undefined ? { externalRef: existing.externalRef } : {}),
            board: boardSlug,
            parentSessionId: existing.parentSessionId,
            relatedSessionIds: existing.relatedSessionIds,
            status: 'active',
            summary: existing.summary,
            focusFiles: existing.focusFiles,
            source: existing.source ?? 'manual',
            ...(existing.model !== undefined ? { model: existing.model } : {}),
            ...(existing.branchReason !== undefined ? { branchReason: existing.branchReason } : {}),
            createdAt: existing.createdAt,
            updatedAt: nowStr,
          });
          await ensureDir(this.sessionsDir);
          const filePath = await this.safeSessionFilePath(reactivatedMeta.id);
          assertActive();
          await atomicWriteFile(filePath, dumpYaml(reactivatedMeta));
          activeExisting = { ...existing, ...reactivatedMeta };
        }

        const [boardConfig, existingCursor] = await Promise.all([
          this.readBoardConfig(boardSlug),
          this.readSessionCursor(activeExisting.id),
        ]);
        const lastSynced =
          existingCursor?.syncedRevisions[boardSlug] ??
          (boardSlug === activeExisting.board ? (activeExisting.lastSyncedRevision ?? 0) : 0);

        if (lastSynced >= boardConfig.revision) {
          return { action: 'noop' as const };
        }

        let digestResult: SessionDigestResult;
        if (
          cachedFastDigest &&
          cachedFastDigest.sessionId === activeExisting.id &&
          cachedFastDigest.boardSlug === boardSlug &&
          cachedFastDigest.lastSynced === lastSynced &&
          cachedFastDigest.revision === boardConfig.revision
        ) {
          digestResult = cachedFastDigest.result;
        } else {
          let lockedTailEvents: BoardEvent[] | null = null;
          try {
            lockedTailEvents = await this.readEventsSince(
              boardSlug,
              lastSynced,
              boardConfig.revision,
              { requireFile: true },
            );
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              lockedTailEvents = null;
            } else {
              throw err;
            }
          }
          const lockedCoverage =
            lockedTailEvents !== null
              ? checkEventRevisionCoverage(lockedTailEvents, lastSynced, boardConfig.revision)
              : { complete: false, missingRevisions: [] };
          if (!lockedCoverage.complete || lockedTailEvents === null) {
            // P1 #5: Fail closed on missing/incomplete events.jsonl — leave cursor unchanged.
            return { action: 'noop' as const };
          }
          digestResult = buildSessionDriftDigest({
            sessionId: activeExisting.id,
            lastSyncedRevision: lastSynced,
            currentRevision: boardConfig.revision,
            events: lockedTailEvents,
            maxLines: params.maxDigestLines,
          });
        }

        if (digestResult.behindBy === 0 || digestResult.digest.length === 0) {
          // H8 + R2-2: Fast-forward runtime cursor using unlocked helper (workspace lock already held)
          assertActive();
          await this.commitHookDeliveryUnlocked({
            sessionId: activeExisting.id,
            boardSlug,
            revision: boardConfig.revision,
            stampCursorThrottle: false,
            now: nowStr,
          });
          return { action: 'noop' as const };
        }

        if (params.throttleMs !== undefined && existingCursor?.lastCursorInjectAt) {
          const lastInjectMs = Date.parse(existingCursor.lastCursorInjectAt);
          if (Number.isFinite(lastInjectMs) && nowMs - lastInjectMs < params.throttleMs) {
            return { action: 'throttled' as const };
          }
        }

        const pendingAck: HookDeliveryAck = {
          sessionId: activeExisting.id,
          boardSlug,
          revision: boardConfig.revision,
          stampCursorThrottle: params.throttleMs !== undefined,
          now: nowStr,
        };

        let hydratedCursor = existingCursor;
        if (!params.deferCursorCommit) {
          assertActive();
          hydratedCursor = await this.commitHookDeliveryUnlocked(pendingAck);
        }

        return {
          action: 'digest' as const,
          session: this.hydrateSession(activeExisting, boardSlug, hydratedCursor),
          boardConfig,
          digestResult,
          pendingAck,
        };
      },
      this.deckDir,
      { maxWaitMs },
    );
  }

  /**
   * Hook helper for SessionEnd / sessionEnd (AC5.2, D11, D12, N3):
   * Marks the matching session `idle` without bumping board.yaml.
   */
  public async markHookSessionIdle(params: {
    externalRef: string;
    harness?: string;
    maxWaitMs?: number;
    onCorruptSession?: (filePath: string, message: string) => void;
  }): Promise<boolean> {
    const onCorrupt = (filePath: string, err: unknown) => {
      params.onCorruptSession?.(filePath, err instanceof Error ? err.message : String(err));
    };
    const fastMatch = (await this.listAllRawSessions({ skipCorrupt: true, onCorrupt })).find((s) =>
      sameSessionExternalRef(s.externalRef, s.harness, params.externalRef, params.harness),
    );
    if (
      !fastMatch ||
      fastMatch.status === 'idle' ||
      fastMatch.status === 'completed' ||
      fastMatch.status === 'archived'
    ) {
      return false;
    }

    const maxWaitMs = params.maxWaitMs ?? 800;
    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        await this.migrateLegacySessionsUnlocked(assertActive, { skipCorrupt: true, onCorrupt });
        const current = (await this.listAllRawSessions({ skipCorrupt: true, onCorrupt })).find((s) =>
          sameSessionExternalRef(s.externalRef, s.harness, params.externalRef, params.harness),
        );
        if (
          !current ||
          current.status === 'idle' ||
          current.status === 'completed' ||
          current.status === 'archived'
        ) {
          return false;
        }
        const meta = SessionMetadataSchema.parse({
          id: current.id,
          title: current.title,
          harness: current.harness,
          ...(current.externalRef !== undefined ? { externalRef: current.externalRef } : {}),
          board: current.board,
          parentSessionId: current.parentSessionId,
          relatedSessionIds: current.relatedSessionIds,
          status: 'idle',
          summary: current.summary,
          focusFiles: current.focusFiles,
          source: current.source ?? 'manual',
          ...(current.model !== undefined ? { model: current.model } : {}),
          ...(current.branchReason !== undefined ? { branchReason: current.branchReason } : {}),
          createdAt: current.createdAt,
          updatedAt: nowIso(),
        });
        await ensureDir(this.sessionsDir);
        const filePath = await this.safeSessionFilePath(meta.id);
        assertActive();
        await atomicWriteFile(filePath, dumpYaml(meta));
        return true;
      },
      this.deckDir,
      { maxWaitMs },
    );
  }

  /** Commit normalized, verified messages, entities and receipt under the existing journal lock.
   * The caller must be the trusted parser or direct human ingest adapter, never model output. */
  public async commitSemanticCapture(boardSlug: string | undefined, batch: CaptureBatch, receipt: SemanticCaptureReceipt, revalidate: () => Promise<void> = async () => {}): Promise<{ decisions: Decision[]; questions: OpenQuestion[]; replay: boolean }> {
    semanticCaptureInput(batch, [], receipt.input.startIndex); // Enforce range/identity limits before entering the lock.
    return this.commitCapture(boardSlug, batch, revalidate, receipt);
  }

  /** Read only a progress hint; the transaction rechecks the full source prefix. */
  public async semanticCaptureConsumedCount(boardSlug: string, stream: string): Promise<number> {
    const key = crypto.createHash('sha256').update(stream).digest('hex');
    const raw = await readFileStrict(await this.safeBoardFilePath(boardSlug, 'captures', `cursor_${key}.json`));
    if (!raw) return 0;
    const receipt = JSON.parse(raw);
    if (!receipt.semantic || !Array.isArray(receipt.hashes)) throw new ConflictError('An existing stream cannot change to semantic extraction.');
    return receipt.hashes.length;
  }

  /** Archive only an already retired stream. This never creates a receipt, advances
   * consumption, or mutates decisions. Keep publication inside the receipt lock. */
  public async withCaptureArchiveGuard<T>(boardSlug: string, batch: CaptureBatch, disposition: 'processed' | 'ignored', publish: () => Promise<T>): Promise<T> {
    return this.withCaptureReceiptGuard(boardSlug, batch, disposition === 'processed' ? 'consumed' : 'absent', publish);
  }

  /** Neutral read-only guard for immutable evidence publication as well as archive. */
  public async withCaptureReceiptGuard<T>(boardSlug: string, batch: CaptureBatch, expected: 'consumed' | 'absent', publish: () => Promise<T>): Promise<T> {
    batch = structuredClone(batch);
    return withWorkspaceLock(this.runtimeDir, async assertActive => {
      const key = crypto.createHash('sha256').update(batch.stream).digest('hex');
      const raw = await readFileStrict(await this.safeBoardFilePath(boardSlug, 'captures', `cursor_${key}.json`));
      if (expected === 'absent') {
        if (raw !== null) throw new ConflictError('Observation already has a capture receipt. Review its retained evidence.');
      } else {
        if (!raw) throw new ConflictError('Completed observation has no capture receipt. Retained evidence cannot be archived.');
        const previous = JSON.parse(raw);
        if (previous.sourceAuthorization !== undefined && JSON.stringify(previous.sourceAuthorization) !== JSON.stringify(batch.sourceAuthorization)) throw new ConflictError('Capture source authorization changed. Retained evidence cannot be archived.');
        const hashes = captureMessageHashes(batch, true);
        if (previous.semantic !== true || Boolean(previous.finalizedNative) !== Boolean(batch.finalizedNative)
          || previous.sourceIdentity !== batch.sourceIdentity
          || (previous.sessionExternalRef !== undefined && previous.sessionExternalRef !== batch.sessionExternalRef)
          || !Array.isArray(previous.hashes) || JSON.stringify(previous.hashes) !== JSON.stringify(hashes)
          || !Array.isArray(previous.handledIds) || batch.messages.some(m => !previous.handledIds.includes(m.id))) {
          throw new ConflictError('Capture receipt does not fully match the completed observation. Retained evidence cannot be archived.');
        }
      }
      assertActive();
      return publish();
    }, this.deckDir);
  }

  public async commitCapture(boardSlug: string | undefined, batch: CaptureBatch, revalidate: () => Promise<void> = async () => {}, semantic?: SemanticCaptureReceipt): Promise<{ decisions: Decision[]; questions: OpenQuestion[]; replay: boolean }> {
    const verifyAuthorization = captureAuthorizationGuard(batch, this.deckDir, boardSlug);
    batch = structuredClone(batch);
    if (semantic) { semantic = structuredClone(semantic); semanticCaptureInput(batch, [], semantic.input.startIndex); }
    if (batch.messages.length > 20000) throw new ValidationError('Capture range is too large.');
    const streamKey = crypto.createHash('sha256').update(batch.stream).digest('hex');
    const candidates = semantic ? validateSemanticCapture(batch, semantic) : extractCaptureCandidates(batch.messages);
    const finalized = batch.finalizedNative || Boolean(semantic);
    const hashes = captureMessageHashes(batch, finalized);
    return this.mutate(boardSlug, { type: 'system', harness: 'capture' }, async tx => {
      await verifyAuthorization(tx.slug);
      await revalidate();
      const cursorPath = await this.safeBoardFilePath(tx.slug, 'captures', `cursor_${streamKey}.json`);
      const raw = await readFileStrict(cursorPath);
      const previous = raw ? JSON.parse(raw) as { sourceIdentity: string; sourceAuthorization?: CaptureBatch['sourceAuthorization']; sessionExternalRef?: string; hashes: string[]; decisionIds: string[]; handledIds?: string[]; finalizedNative?: boolean; semantic?: boolean; nativeState?: CaptureBatch['nativeState'] } : null;
      if (previous && JSON.stringify(previous.sourceAuthorization) !== JSON.stringify(batch.sourceAuthorization)) throw new ConflictError('Capture source authorization cannot change for a consumed stream.');
      if (previous?.sessionExternalRef && previous.sessionExternalRef !== batch.sessionExternalRef) throw new ConflictError('Capture session identity changed.');
      if (previous && Boolean(previous.finalizedNative) !== Boolean(batch.finalizedNative)) throw new ConflictError('Capture receipt mode cannot change.');
      if (previous && Boolean(previous.semantic) !== Boolean(semantic)) throw new ConflictError('Capture extraction mode cannot change for an existing stream.');
      if (previous && (previous.sourceIdentity !== batch.sourceIdentity || previous.hashes.length > hashes.length || previous.hashes.some((hash, index) => hashes[index] !== hash))) {
        throw new ConflictError('Capture source was replaced, truncated or rewritten. Cursor not advanced.');
      }
      const consumed = previous?.hashes.length ?? 0;
      if (semantic && semantic.input.startIndex > consumed) throw new ConflictError('Semantic source window skips unconsumed messages.');
      const handledIds = previous?.handledIds ?? [];
      const pendingCandidates = candidates.filter(c => !handledIds.includes(c.messageId));
      if (consumed === hashes.length && previous && !pendingCandidates.length && JSON.stringify(previous.nativeState) === JSON.stringify(batch.nativeState)) return { decisions: [], questions: [], replay: true };
      const existing = await this.listDecisions(tx.slug);
      if (semantic && JSON.stringify(semanticCaptureInput(batch, existing, semantic.input.startIndex).decisions) !== JSON.stringify(semantic.input.decisions)) throw new ConflictError('Semantic accepted context changed. Re-extract against current decisions.');
      // Resolve under the same transaction as capture publication. Capturing a
      // message does not acknowledge delivered context or replace session metadata.
      let captureSessionId: string | undefined;
      if (batch.sessionExternalRef) {
        if (batch.sessionExternalRef !== `${batch.harness}:enrolled:${batch.sessionExternalRef.split(':').at(-1)}` || !/^[a-f0-9]{64}$/.test(batch.sessionExternalRef.split(':').at(-1)!)) throw new ValidationError('Invalid enrolled capture session identity.');
        const session = await this.findSessionByExternalRef(batch.sessionExternalRef, batch.harness);
        if (session && session.board !== tx.slug) throw new ConflictError('Captured session belongs to another board. Restore its binding before retrying.');
        captureSessionId = session?.id ?? (await this.registerSessionUnlocked(tx, {
          title: `${batch.harness} captured session`, harness: batch.harness,
          externalRef: batch.sessionExternalRef, lastSyncedRevision: 0,
        })).id;
      }
      const captureActor = captureSessionId ? { ...tx.actor, sessionId: captureSessionId } : tx.actor;
      const decisions: Decision[] = []; const questions: OpenQuestion[] = [];
      for (const candidate of pendingCandidates) {
        const messageKey = crypto.createHash('sha256').update(`${batch.stream}:${candidate.candidateKey ?? candidate.messageId}`).digest('hex');
        const provenance: CaptureProvenance = {
          harness: batch.harness, profile: batch.profile, sourceSession: crypto.createHash('sha256').update(batch.session).digest('hex'),
          ...(captureSessionId ? { sessionId: captureSessionId } : {}),
          branch: batch.messages.find(m => m.id === candidate.messageId)!.branch, parserVersion: batch.parserVersion, extractorVersion: semantic?.extractorVersion ?? 'commitment-grammar-v2', messageKey,
          evidence: candidate.evidence, settingsRevision: tx.initialConfig.revision,
          ...(batch.sourceAuthorization ? { sourceAuthorization: batch.sourceAuthorization } : {}),
        };
        if (candidate.kind === 'question') {
          const question = OpenQuestionSchema.parse({ id: `question_${messageKey.slice(0, 32)}`, title: candidate.title, version: 1, provenance });
          tx.stageFile(await this.safeBoardFilePath(tx.slug, 'questions', `${question.id}.json`), JSON.stringify(question) + '\n', { noClobber: true });
          tx.addEvent({ kind: 'question.captured', entityId: question.id, summary: question.title, actor: captureActor });
          questions.push(question); continue;
        }
        const normalizedTitle = (title: string) => title.toLowerCase().replace(/^(use|adopt|choose) /, '').replace(/[.!]$/, '');
        const target = candidate.supersedes ? existing.find(d => d.id === candidate.supersedes!.id) : candidate.replacesTitle ? existing.find(d => normalizedTitle(d.title) === normalizedTitle(candidate.replacesTitle!)) : undefined;
        if (candidate.supersedes && (!target || target.status !== 'accepted' || (target.version ?? 1) !== candidate.supersedes.version)) throw new ConflictError('Semantic supersession target changed. Re-extract against current accepted context.');
        const topic = explicitDecisionTopic(candidate.title);
        const sameTopicConflicts = topic ? existing.filter(d => d.status === 'accepted' && explicitDecisionTopic(d.title)?.topic === topic.topic && capturedChoicesConflict(explicitDecisionTopic(d.title)!.choice, topic.choice)).map(d => d.id) : [];
        const inferredConflicts = candidate.replacesTitle && (!target || target.status !== 'accepted') ? existing.filter(d => d.status === 'accepted').map(d => d.id) : candidate.replacesTitle || candidate.supersedes ? [] : sameTopicConflicts;
        const conflicts = [...new Set([...inferredConflicts, ...(candidate.conflictsWith ?? [])])];
        const decision = await this.recordDecisionUnlocked(tx, {
          id: `dec_capture_${messageKey.slice(0, 32)}`, title: candidate.title,
          ...(candidate.tags ? { tags: candidate.tags } : topic ? { tags: [topic.topic] } : {}),
          ...(candidate.summary !== undefined ? { summary: candidate.summary, rationale: candidate.rationale } : {}),
          status: candidate.authority && tx.initialConfig.automaticallyAcceptCapturedDecisions && !conflicts.length && (!candidate.replacesTitle || target) ? 'accepted' : 'proposed',
          ...(target?.status === 'accepted' ? { supersedes: target.id, expectedSupersedesVersion: target.version ?? 1 } : {}),
        }, captureActor, existing, { provenance, ...(conflicts.length ? { conflictsWith: conflicts } : {}) });
        decisions.push(decision);
      }
      const receipt = { sourceIdentity: batch.sourceIdentity, ...(batch.sessionExternalRef ? { sessionExternalRef: batch.sessionExternalRef } : {}), hashes, ...(batch.finalizedNative ? { finalizedNative: true, nativeState: batch.nativeState } : {}), ...(semantic ? { semantic: true, inputHash: semantic.inputHash, extractorVersion: semantic.extractorVersion, selection: semantic.selection } : {}), handledIds: finalized ? batch.messages.map(m => m.id) : [...handledIds, ...pendingCandidates.map(c => c.messageId)], decisionIds: [...(previous?.decisionIds ?? []), ...decisions.map(d => d.id)] };
      tx.stageFile(cursorPath, JSON.stringify({ ...receipt, ...(batch.sourceAuthorization ? { sourceAuthorization: batch.sourceAuthorization } : {}) }) + '\n');
      tx.addEvent({ kind: 'capture.received', actor: captureActor, summary: `Captured ${decisions.length} decisions and ${questions.length} questions`, details: { streamKey, from: consumed, to: hashes.length, parserVersion: batch.parserVersion, decisionIds: decisions.map(d => d.id), questionIds: questions.map(q => q.id) } });
      return { decisions, questions, replay: false };
    });
  }

  /** Protected native processor progress is part of the same capture journal receipt. */
  public async readNativeCaptureState(boardSlug: string, stream: string): Promise<CaptureBatch['nativeState']> {
    const key = crypto.createHash('sha256').update(stream).digest('hex');
    const raw = await readFileStrict(await this.safeBoardFilePath(boardSlug, 'captures', `cursor_${key}.json`));
    return raw ? JSON.parse(raw).nativeState : undefined;
  }

  public async ingestHumanText(boardSlug: string | undefined, requestId: string, text: string): Promise<{ decisions: Decision[]; questions: OpenQuestion[]; replay: boolean }> {
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId) || text.length > 16000) throw new ValidationError('Invalid ingest request.');
    // Direct authenticated user action only. No embedded role labels or supplied authority fields.
    return this.commitCapture(boardSlug, { stream: `explicit:${requestId}`, sourceIdentity: requestId, harness: 'human', profile: 'explicit', session: requestId, parserVersion: 'explicit-v1', messages: [{ id: requestId, role: 'user', origin: 'human', text, branch: 'main' }] });
  }

  public async listOpenQuestions(boardSlug?: string): Promise<OpenQuestion[]> {
    const slug = await this.resolveBoardSlug(boardSlug);
    const dir = await this.safeBoardFilePath(slug, 'questions');
    const files = await listFilesStrict(dir, '.json');
    return Promise.all(files.map(async file => OpenQuestionSchema.parse(JSON.parse((await readFileStrict(await this.safeBoardFilePath(slug, 'questions', file)))!))));
  }

  public async resolveOpenQuestion(boardSlug: string | undefined, id: string, expectedVersion: number, decisionId: string): Promise<OpenQuestion> {
    validateEntityId(id); validateEntityId(decisionId);
    return this.mutate(boardSlug, { type: 'human' }, async tx => {
      const file = await this.safeBoardFilePath(tx.slug, 'questions', `${id}.json`);
      const raw = await readFileStrict(file);
      if (!raw) throw new NotFoundError('Open question not found.');
      const current = OpenQuestionSchema.parse(JSON.parse(raw));
      if (current.version !== expectedVersion || current.status !== 'open') throw new ConflictError('Question changed.');
      const decision = await this.readDecisionById(tx.slug, decisionId);
      if (decision?.status !== 'accepted') throw new ConflictError('Resolve with a current accepted decision.');
      const updated = { ...current, version: current.version + 1, status: 'resolved' as const, resolutionDecisionId: decisionId };
      tx.stageFile(file, JSON.stringify(updated) + '\n');
      tx.addEvent({ kind: 'question.resolved', entityId: id, summary: `Resolved question with ${decisionId}`, details: { before: current, after: updated } });
      return updated;
    });
  }

  public async recordDecision(
    boardSlug: string | undefined,
    input: {
      id?: string;
      title: string;
      status?: DecisionStatus;
      supersedes?: string | null;
      expectedSupersedesVersion?: number;
      sessionId?: string | null;
      tags?: string[];
      summary?: string;
      rationale?: string;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Decision> {
    return this.mutate(boardSlug, actor, (tx) => this.recordDecisionUnlocked(tx, input));
  }

  public async updateDecision(
    boardSlug: string | undefined,
    decisionId: string,
    rawPatch: Partial<Pick<Decision, 'title' | 'status' | 'summary' | 'rationale' | 'tags' | 'supersedes'>> & { expectedVersion?: number; expectedSupersedesVersion?: number },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Decision> {
    validateEntityId(decisionId, 'decisionId');
    const patch = parseStrict(UpdateDecisionPatchSchema.omit({ actor: true }), rawPatch, 'decision patch');
    return this.mutate(boardSlug, actor, async tx => {
      const existing = await this.readDecisionById(tx.slug, decisionId);
      if (!existing) throw new NotFoundError(`Decision ${decisionId} not found.`);
      assertDecisionVersion(existing, patch.expectedVersion);
      if ((existing.supersededBy && (patch.supersedes !== undefined || patch.status === 'accepted')) || patch.status === 'superseded') {
        throw new ValidationError('Correct the current decision or undo the supersession first.');
      }
      const { expectedVersion: _, expectedSupersedesVersion, ...changes } = patch;
      const now = nowIso();
      const updated = DecisionSchema.parse({ ...existing, ...changes, version: (existing.version ?? 1) + 1, updatedAt: now });
      const before: Decision[] = [existing];
      const after: Decision[] = [updated];
      const previouslyActive = existing.status === 'accepted' && existing.supersedes;
      const nextActive = updated.status === 'accepted' && updated.supersedes;
      if (previouslyActive && previouslyActive !== nextActive) {
        const old = await this.readDecisionById(tx.slug, previouslyActive);
        if (!old || old.supersededBy !== existing.id) throw new ConflictError('Supersession graph changed.');
        const restored = DecisionSchema.parse({ ...old, status: old.status === 'superseded' ? old.statusBeforeSupersede ?? 'accepted' : old.status, supersededBy: null, statusBeforeSupersede: undefined, version: (old.version ?? 1) + 1, updatedAt: now });
        before.push(old); after.push(restored);
        tx.addEvent({ kind: 'decision.updated', entityId: old.id, summary: `Restored decision ${old.id}`, details: { before: old, after: restored, unSupersededBy: updated.id } });
      }
      if (nextActive && nextActive !== previouslyActive) {
        const observedTarget = await this.readDecisionById(tx.slug, nextActive);
        if (!observedTarget || expectedSupersedesVersion === undefined || (observedTarget.version ?? 1) !== expectedSupersedesVersion) throw new ConflictError('Supersession target changed or was not observed. Reload before acceptance.');
        const target = await this.applySupersessionUnlocked(tx, updated.id, nextActive, now, expectedSupersedesVersion);
        if (target) {
          before.push(target);
          // applySupersessionUnlocked already staged this node.
          after.push(DecisionSchema.parse({ ...target, status: 'superseded', supersededBy: updated.id, statusBeforeSupersede: target.status, version: (target.version ?? 1) + 1, updatedAt: now }));
        }
      }
      for (const node of after) {
        if (node.id === nextActive && nextActive !== previouslyActive) continue;
        const { rationale, ...fm } = node;
        tx.stageFile(await this.safeBoardFilePath(tx.slug, 'decisions', `${node.id}.md`), stringifyFrontmatter(fm, rationale));
      }
      tx.addEvent({
        kind: nextActive && nextActive !== previouslyActive ? 'decision.superseded' : 'decision.updated',
        entityId: updated.id,
        summary: `Updated decision ${updated.id} ("${updated.title}") [${updated.status}]`,
        details: { before: nextActive && nextActive !== previouslyActive ? before.find(d => d.id === nextActive) : { status: existing.status, title: existing.title, summary: existing.summary }, after: nextActive && nextActive !== previouslyActive ? updated : { status: updated.status, title: updated.title, summary: updated.summary }, ...(nextActive ? { supersedes: nextActive } : {}), undo: { before, after } },
      });
      return updated;
    });
  }

  public async undoDecision(boardSlug: string | undefined, decisionId: string, expectedVersion: number, actor: Actor = { type: 'human' }): Promise<Decision> {
    validateEntityId(decisionId, 'decisionId');
    return this.mutate(boardSlug, actor, async tx => {
      const events = await this.readEvents(tx.slug, tx.initialConfig.revision);
      const existing = await this.readDecisionById(tx.slug, decisionId);
      if (!existing) throw new NotFoundError('Decision not found.');
      const repeated = events.find(e => e.kind === 'decision.undone' && e.entityId === decisionId && e.details?.expectedVersion === expectedVersion);
      if (repeated) return existing;
      assertDecisionVersion(existing, expectedVersion);
      const event = [...events].reverse().find(e => e.entityId === decisionId && e.details?.undo);
      if (!event) throw new ConflictError('No reversible decision event is available.');
      const undo = event.details!.undo as { before: Decision[]; after: Decision[] };
      for (const node of undo.after) {
        const current = await this.readDecisionById(tx.slug, node.id);
        if (!current || decisionIdentity(current) !== decisionIdentity(node)) throw new ConflictError('Decision graph changed after this event.');
      }
      let result = existing;
      for (const node of undo.after) {
        const prior = undo.before.find(d => d.id === node.id);
        const compensated = DecisionSchema.parse({ ...(prior ?? node), ...(prior ? {} : { status: 'rejected', supersededBy: null }), version: (node.version ?? 1) + 1, updatedAt: nowIso() });
        const { rationale, ...fm } = compensated;
        tx.stageFile(await this.safeBoardFilePath(tx.slug, 'decisions', `${node.id}.md`), stringifyFrontmatter(fm, rationale));
        if (node.id === decisionId) result = compensated;
        else tx.addEvent({ kind: 'decision.updated', entityId: node.id, summary: `Restored decision ${node.id}`, details: { before: node, after: compensated, compensationFor: event.id } });
      }
      tx.addEvent({ kind: 'decision.undone', entityId: decisionId, summary: `Undid decision change ${decisionId}`, details: { eventId: event.id, expectedVersion, before: existing, after: result } });
      return result;
    });
  }

  public async upsertTask(
    boardSlug: string | undefined,
    input: {
      id?: string;
      title: string;
      column?: TaskColumn;
      priority?: TaskPriority;
      assignee?: string;
      linkedSessionIds?: string[];
      linkedDecisionIds?: string[];
      tags?: string[];
      description?: string;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Task> {
    return this.mutate(boardSlug, actor, (tx) => this.upsertTaskUnlocked(tx, input));
  }

  /**
   * Locked atomic task PATCH: reads latest task INSIDE the lock and merges only
   * fields explicitly present in `patch`, preventing silent field loss under concurrent PATCHes.
   */
  public async patchTask(
    boardSlug: string | undefined,
    taskId: string,
    rawPatch: Partial<
      Pick<
        Task,
        | 'title'
        | 'column'
        | 'priority'
        | 'assignee'
        | 'linkedSessionIds'
        | 'linkedDecisionIds'
        | 'tags'
        | 'description'
      >
    >,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Task> {
    validateEntityId(taskId, 'taskId');
    const patch = parseStrict(PatchTaskInputSchema.omit({ actor: true }), rawPatch, 'task patch');

    return this.mutate(boardSlug, actor, async (tx) => {
      const existing = await this.readTaskById(tx.slug, taskId);
      if (!existing) {
        throw new NotFoundError(`Task "${taskId}" not found on board "${tx.slug}".`);
      }
      const taskPath = await this.safeBoardFilePath(tx.slug, 'tasks', `${existing.id}.md`);

      const updated = TaskSchema.parse({
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.column !== undefined ? { column: patch.column } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.assignee !== undefined ? { assignee: patch.assignee } : {}),
        ...(patch.linkedSessionIds !== undefined ? { linkedSessionIds: patch.linkedSessionIds } : {}),
        ...(patch.linkedDecisionIds !== undefined ? { linkedDecisionIds: patch.linkedDecisionIds } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: nowIso(),
      });

      const { description, ...frontmatter } = updated;
      tx.stageFile(taskPath, stringifyFrontmatter(frontmatter, description));
      tx.addEvent({
        kind: 'task.updated',
        entityId: updated.id,
        summary: `Updated ${updated.id} ("${updated.title}") → ${updated.column}`,
        details: {
          before: { column: existing.column, title: existing.title },
          after: { column: updated.column, title: updated.title },
        },
      });
      return updated;
    });
  }

  public async deleteTask(
    boardSlug: string | undefined,
    taskId: string,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<void> {
    validateEntityId(taskId, 'taskId');
    await this.mutate(boardSlug, actor, async (tx) => {
      const taskPath = await this.safeBoardFilePath(tx.slug, 'tasks', `${taskId}.md`);
      let existing: Task | null = null;
      const raw = await readFileStrict(taskPath);
      if (raw !== null) {
        try {
          const { data, body } = parseFrontmatter<Record<string, unknown>>(raw);
          const parsed = TaskSchema.safeParse({ ...data, description: body });
          if (parsed.success) existing = parsed.data;
        } catch {
          // Deleting a corrupt task file must succeed as the user's remedy (R3-4)
          existing = null;
        }
      }
      tx.stageDelete(taskPath);
      tx.addEvent({
        kind: 'task.deleted',
        entityId: taskId,
        summary: `Deleted task ${taskId}`,
        details: {
          before: existing ? { column: existing.column, title: existing.title } : null,
          after: null,
        },
      });
    });
  }

  public async upsertDiagram(
    boardSlug: string | undefined,
    input: {
      id?: string;
      title: string;
      kind?: DiagramKind;
      content: string;
      description?: string;
      basedOnDecisions?: string[];
      sessionId?: string | null;
      jobId?: string;
      leaseToken?: string;
      expectedVersion?: number;
      expectedCreatedAt?: string;
      expectedDecisionIds?: string[];
      expectedContentHash?: string;
      expectedDecisionDigest?: string;
      requireExisting?: boolean;
      note?: string;
      now?: Date;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Diagram> {
    return this.mutate(boardSlug, actor, (tx) => this.upsertDiagramUnlocked(tx, input));
  }

  private async cancelOpenRefreshJobsForArtifactUnlocked(
    tx: MutationContext,
    artifactType: RefreshJobArtifactType,
    artifactId: string,
    reason: string,
  ): Promise<void> {
    const jobs = await this.listJobsRaw(tx.slug);
    const nowStr = nowIso();
    for (const job of jobs) {
      if (job.artifactType !== artifactType || job.artifactId !== artifactId) continue;
      if (job.status !== 'queued' && job.status !== 'claimed') continue;
      const { leaseToken: _legacyToken, ...cleanJob } = job;
      const failed = RefreshJobSchema.parse({
        ...cleanJob,
        status: 'failed',
        leaseTokenHash: null,
        leaseExpiresAt: null,
        result: { error: reason },
        updatedAt: nowStr,
      });
      const jobPath = await this.safeBoardFilePath(tx.slug, 'jobs', `${failed.id}.yaml`);
      tx.stageFile(jobPath, ContextDeckStore.serializeJobForDisk(failed));
      tx.addEvent({
        kind: 'job.failed',
        entityId: failed.id,
        summary: `Cancelled refresh job ${failed.id}: ${reason}`,
      });
    }
  }

  public async deleteDiagram(
    boardSlug: string | undefined,
    diagramId: string,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<void> {
    validateEntityId(diagramId, 'diagramId');
    await this.mutate(boardSlug, actor, async (tx) => {
      const [metaPath, mmdPath, excalPath] = await Promise.all([
        this.safeBoardFilePath(tx.slug, 'diagrams', `${diagramId}.meta.yaml`),
        this.safeBoardFilePath(tx.slug, 'diagrams', `${diagramId}.mmd`),
        this.safeBoardFilePath(tx.slug, 'diagrams', `${diagramId}.excalidraw`),
      ]);
      tx.stageDelete(metaPath);
      tx.stageDelete(mmdPath);
      tx.stageDelete(excalPath);
      await this.cancelOpenRefreshJobsForArtifactUnlocked(
        tx,
        'diagram',
        diagramId,
        `Target diagram "${diagramId}" was deleted.`,
      );
      tx.addEvent({
        kind: 'diagram.deleted',
        entityId: diagramId,
        summary: `Deleted diagram ${diagramId}`,
      });
    });
  }

  /**
   * Add a media artifact. Big media copies (sourceFilePath / fileBuffer / pre-staged upload)
   * are staged to a temp file in media/ OUTSIDE the workspace lock (D1), then moved into place
   * atomically inside mutate().
   */
  public async addMedia(
    boardSlug: string | undefined,
    input: {
      id?: string;
      title: string;
      kind: MediaKind;
      mimeType?: string;
      sourceFilePath?: string;
      stagedTempPath?: string;
      fileBuffer?: Buffer;
      fileName?: string;
      externalUrl?: string;
      content?: string;
      transcript?: string;
      chapters?: Array<{ timeSec: number; title: string }>;
      durationSec?: number;
      tags?: string[];
      basedOnDecisions?: string[];
      sessionId?: string | null;
      customLensId?: string;
      metadata?: Record<string, unknown>;
      maxBytes?: number;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<MediaArtifact> {
    const limit = input.maxBytes ?? this.maxMediaBytes;
    let preStagedTmp: string | undefined;
    let storedFileName: string | undefined;
    let ownPreStagedTmp = false;

    const safeExt = (rawName: string): string => {
      const ext = path.extname(rawName).toLowerCase();
      return /^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '';
    };

    try {
      if (input.externalUrl !== undefined) {
        validateHttpUrl(input.externalUrl, 'externalUrl');
      }
      const id = input.id ? validateEntityId(input.id, 'mediaId') : shortId('art');
      const slug = await this.resolveBoardSlug(boardSlug);
      // Verify board exists before staging big files
      await this.readBoardConfig(slug);
      const mediaDir = await this.safeBoardFilePath(slug, 'media');
      await ensureDir(mediaDir);

      // Stage file bytes OUTSIDE the lock (D1). Immutable `<id>.v1<ext>` naming (D19).
      if (input.stagedTempPath) {
        const ext = input.fileName ? safeExt(input.fileName) : safeExt(input.stagedTempPath);
        storedFileName = `${id}.v1${ext}`;
        // Ensure stagedTempPath lives inside mediaDir (same filesystem for atomic rename);
        // once validated, addMedia owns temp cleanup on every path (H2).
        const canonicalStagedTmp = await canonicalizePath(input.stagedTempPath);
        const verifiedTmp = await assertContainedPath(mediaDir, canonicalStagedTmp, {
          label: 'staged upload file',
        });
        preStagedTmp = verifiedTmp;
        ownPreStagedTmp = true;
      } else if (input.sourceFilePath) {
        const ext = safeExt(input.sourceFilePath);
        storedFileName = `${id}.v1${ext}`;
        const staged = await streamFileToTempFsync(input.sourceFilePath, mediaDir, limit);
        preStagedTmp = staged.tmpPath;
        ownPreStagedTmp = true;
      } else if (input.fileBuffer) {
        if (input.fileBuffer.length > limit) {
          throw new ValidationError(`Uploaded file exceeds limit of ${limit} bytes.`);
        }
        const ext = input.fileName ? safeExt(input.fileName) : '';
        storedFileName = `${id}.v1${ext}`;
        preStagedTmp = await writeTempFileFsync(mediaDir, input.fileBuffer, '.tmp-media-');
        ownPreStagedTmp = true;
      } else if (
        input.content !== undefined &&
        (input.kind === 'doc' || input.kind === 'html' || input.kind === 'json')
      ) {
        const ext = input.kind === 'html' ? '.html' : input.kind === 'json' ? '.json' : '.md';
        storedFileName = `${id}.v1${ext}`;
        preStagedTmp = await writeTempFileFsync(mediaDir, input.content, '.tmp-media-');
        ownPreStagedTmp = true;
      }

      const sessionId = input.sessionId ?? actor.sessionId ?? null;
      const eventActor: Actor = sessionId ? { ...actor, sessionId } : actor;

      return await this.mutate(slug, eventActor, async (tx) => {
        const now = nowIso();
        const ev = tx.addEvent({
          kind: 'media.added',
          entityId: id,
          summary: `Attached ${input.kind} artifact "${input.title}"`,
        });

        const basedOnDecisions = input.basedOnDecisions ?? [];
        const versionEntry = ArtifactVersionEntrySchema.parse({
          version: 1,
          updatedAt: now,
          boardRevision: ev.revision,
          actor: eventActor,
          basedOnDecisions,
          ...(storedFileName ? { filePath: storedFileName } : {}),
        });

        const artifact = MediaArtifactSchema.parse({
          id,
          title: input.title,
          kind: input.kind,
          mimeType: input.mimeType,
          filePath: storedFileName,
          externalUrl: input.externalUrl,
          content: input.content,
          transcript: input.transcript,
          chapters: input.chapters ?? [],
          durationSec: input.durationSec,
          tags: input.tags ?? [],
          basedOnDecisions,
          version: 1,
          history: [versionEntry],
          confirmations: {},
          sessionId,
          boardRevisionAtUpdate: ev.revision,
          customLensId: input.customLensId,
          metadata: input.metadata ?? {},
          createdAt: now,
          updatedAt: now,
        });

        if (preStagedTmp && storedFileName) {
          const finalFilePath = await assertExactContainedPath(
            mediaDir,
            path.join(mediaDir, storedFileName),
            { label: `media file "${storedFileName}"` },
          );
          tx.stagePreStagedFile(preStagedTmp, finalFilePath);
        }

        const metaPath = await assertExactContainedPath(
          mediaDir,
          path.join(mediaDir, `${artifact.id}.meta.yaml`),
          { label: `media meta "${artifact.id}"` },
        );
        const { content: _inlineContent, ...metaOnly } = artifact;
        tx.stageFile(metaPath, dumpYaml(storedFileName ? metaOnly : artifact));

        return artifact;
      });
    } catch (err) {
      // Only remove staged temp if txn.json was NOT written (roll-forward needs it if txn.json exists)
      const txnExists = existsSync(path.join(this.runtimeDir, TXN_FILENAME));
      if (!txnExists) {
        if (ownPreStagedTmp && preStagedTmp) {
          await fs.rm(preStagedTmp, { force: true }).catch(() => {});
        } else if (input.stagedTempPath) {
          // If an error occurred before mediaDir verification, safely clean up if contained under boardsDir
          const base = path.basename(input.stagedTempPath);
          if (base.startsWith('.tmp-')) {
            await Promise.all([
              this.assertBoardsDirSafe(),
              canonicalizePath(input.stagedTempPath),
            ])
              .then(([canonicalBoardsDir, canonicalStaged]) =>
                assertContainedPath(canonicalBoardsDir, canonicalStaged, {
                  label: 'staged upload cleanup',
                }),
              )
              .then((verified) =>
                path.basename(verified).startsWith('.tmp-')
                  ? fs.rm(verified, { force: true })
                  : undefined,
              )
              .catch(() => {});
          }
        }
      }
      throw err;
    }
  }

  public async updateMedia(
    boardSlug: string | undefined,
    mediaId: string,
    patch: Partial<
      Pick<
        MediaArtifact,
        | 'title'
        | 'content'
        | 'transcript'
        | 'chapters'
        | 'durationSec'
        | 'tags'
        | 'basedOnDecisions'
        | 'externalUrl'
        | 'metadata'
      >
    > & {
      mimeType?: string;
      sourceFilePath?: string;
      stagedTempPath?: string;
      fileBuffer?: Buffer;
      fileName?: string;
      maxBytes?: number;
      jobId?: string;
      leaseToken?: string;
      expectedVersion?: number;
      expectedCreatedAt?: string;
      expectedDecisionIds?: string[];
      expectedContentHash?: string;
      expectedDecisionDigest?: string;
      note?: string;
      now?: Date;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<MediaArtifact> {
    validateEntityId(mediaId, 'mediaId');
    const {
      sourceFilePath,
      stagedTempPath,
      fileBuffer,
      fileName,
      mimeType,
      maxBytes,
      now: nowOpt,
      ...metadataPatch
    } = patch;
    const limit = maxBytes ?? this.maxMediaBytes;

    let preStagedTmp: string | undefined;
    let stagedExt = '';
    let ownPreStagedTmp = false;

    const safeExt = (rawName: string): string => {
      const ext = path.extname(rawName).toLowerCase();
      return /^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '';
    };

    try {
      const slug = await this.resolveBoardSlug(boardSlug);
      await this.readBoardConfig(slug);
      const mediaDir = await this.safeBoardFilePath(slug, 'media');
      await ensureDir(mediaDir);

      // Stage big binary files OUTSIDE the workspace lock (D1, D17, D19)
      if (stagedTempPath) {
        stagedExt = fileName ? safeExt(fileName) : safeExt(stagedTempPath);
        const canonicalStagedTmp = await canonicalizePath(stagedTempPath);
        preStagedTmp = await assertContainedPath(mediaDir, canonicalStagedTmp, {
          label: 'staged media update file',
        });
        ownPreStagedTmp = true;
      } else if (sourceFilePath) {
        stagedExt = safeExt(sourceFilePath);
        const staged = await streamFileToTempFsync(sourceFilePath, mediaDir, limit);
        preStagedTmp = staged.tmpPath;
        ownPreStagedTmp = true;
      } else if (fileBuffer) {
        if (fileBuffer.length > limit) {
          throw new ValidationError(`Uploaded file exceeds limit of ${limit} bytes.`);
        }
        stagedExt = fileName ? safeExt(fileName) : '';
        preStagedTmp = await writeTempFileFsync(mediaDir, fileBuffer, '.tmp-media-');
        ownPreStagedTmp = true;
      }

      const stagedBinary = preStagedTmp
        ? { tmpPath: preStagedTmp, ext: stagedExt, mimeType }
        : undefined;

      return await this.mutate(slug, actor, (tx) =>
        this.updateMediaUnlocked(tx, mediaId, metadataPatch as Record<string, unknown>, undefined, stagedBinary, nowOpt),
      );
    } catch (err) {
      const txnExists = existsSync(path.join(this.runtimeDir, TXN_FILENAME));
      if (!txnExists && ownPreStagedTmp && preStagedTmp) {
        await fs.rm(preStagedTmp, { force: true }).catch(() => {});
      }
      throw err;
    }
  }

  public async deleteMedia(
    boardSlug: string | undefined,
    mediaId: string,
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<void> {
    validateEntityId(mediaId, 'mediaId');
    await this.mutate(boardSlug, actor, async (tx) => {
      const existing = await this.readMediaById(tx.slug, mediaId, { loadContent: false });
      const mediaDir = await this.safeBoardFilePath(tx.slug, 'media');
      const metaPath = await assertExactContainedPath(
        mediaDir,
        path.join(mediaDir, `${mediaId}.meta.yaml`),
        { label: `media meta "${mediaId}"` },
      );
      tx.stageDelete(metaPath);

      // D19 / Round 2 P1 #2: Delete ONLY files demonstrably owned by `mediaId` (`<mediaId>` or
      // `<mediaId>.v<N>` with an optional safe extension). Never delete another artifact's file
      // even if a stale or imported history entry references a foreign filename.
      const escapedId = mediaId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const ownedFileRegex = new RegExp(`^${escapedId}(?:\\.v\\d+)?(?:\\.[a-z0-9]{1,12})?$`);
      const filesToDelete = new Set<string>();
      if (existing?.filePath && ownedFileRegex.test(existing.filePath)) {
        filesToDelete.add(existing.filePath);
      }
      for (const h of existing?.history ?? []) {
        if (h.filePath && ownedFileRegex.test(h.filePath)) {
          filesToDelete.add(h.filePath);
        }
      }
      const allMediaFiles = await listFilesStrict(mediaDir);
      const versionRegex = new RegExp(`^${escapedId}\\.v\\d+(?:\\.[a-z0-9]{1,12})?$`);
      for (const file of allMediaFiles) {
        if (versionRegex.test(file)) {
          filesToDelete.add(file);
        }
      }

      for (const relFile of filesToDelete) {
        const assetPath = await assertExactContainedPath(mediaDir, path.join(mediaDir, relFile), {
          label: `media file "${relFile}"`,
        });
        tx.stageDelete(assetPath);
      }

      await this.cancelOpenRefreshJobsForArtifactUnlocked(
        tx,
        'media',
        mediaId,
        `Target media artifact "${mediaId}" was deleted.`,
      );

      tx.addEvent({
        kind: 'media.deleted',
        entityId: mediaId,
        summary: `Removed media artifact ${mediaId}`,
      });
    });
  }

  /**
   * Prune historical `<id>.v<N>.<ext>` media files (AC7.6, D19).
   * Keeps the active `filePath`, the newest `keepVersions` files per artifact, and
   * NEVER removes versions referenced by open (`queued` or `claimed`) jobs.
   */
  public async pruneMedia(
    boardSlug?: string,
    options: { keepVersions?: number; dryRun?: boolean } = {},
  ): Promise<{ prunedFiles: string[]; keptFiles: string[]; freedBytes: number }> {
    const keepVersions = Math.max(1, options.keepVersions ?? 1);
    const dryRun = Boolean(options.dryRun);
    const slug = await this.resolveBoardSlug(boardSlug);

    return withWorkspaceLock(
      this.runtimeDir,
      async (assertActive) => {
        await this.readBoardConfig(slug);
        const mediaDir = await this.safeBoardFilePath(slug, 'media');
        const [artifacts, jobs, allFiles] = await Promise.all([
          this.listMedia(slug, { loadContent: false }),
          this.listJobsRaw(slug),
          listFilesStrict(mediaDir),
        ]);

        const openJobsByMedia = new Map<string, RefreshJob[]>();
        for (const job of jobs) {
          if (job.artifactType !== 'media') continue;
          if (job.status !== 'queued' && job.status !== 'claimed') continue;
          const arr = openJobsByMedia.get(job.artifactId) ?? [];
          arr.push(job);
          openJobsByMedia.set(job.artifactId, arr);
        }

        const protectedFiles = new Set<string>();
        const candidateVersionFiles: Array<{ file: string; mediaId: string; version: number }> = [];
        const versionPattern = /^([A-Za-z0-9][A-Za-z0-9_-]{0,80})\.v([1-9]\d*)(?:\.[a-z0-9]{1,12})?$/;

        for (const art of artifacts) {
          if (art.filePath) protectedFiles.add(art.filePath);
          const openJobs = openJobsByMedia.get(art.id) ?? [];
          const openJobIds = new Set(openJobs.map((j) => j.id));
          for (const openJob of openJobs) {
            if (openJob.inputFilePath) {
              protectedFiles.add(openJob.inputFilePath);
            }
          }
          const minProtectedVer =
            openJobs.length > 0 ? Math.min(...openJobs.map((j) => j.baseVersion)) : Infinity;

          for (const h of art.history) {
            if (!h.filePath) continue;
            if (h.version >= minProtectedVer || (h.createdByJob && openJobIds.has(h.createdByJob))) {
              protectedFiles.add(h.filePath);
            }
          }

          const versionsOnDisk: Array<{ file: string; version: number }> = [];
          for (const file of allFiles) {
            if (file.endsWith('.meta.yaml')) continue;
            const m = file.match(versionPattern);
            if (!m || m[1] !== art.id) continue;
            const ver = Number.parseInt(m[2], 10);
            if (ver >= minProtectedVer) {
              protectedFiles.add(file);
            }
            versionsOnDisk.push({ file, version: ver });
          }

          versionsOnDisk.sort((a, b) => b.version - a.version);
          for (const keep of versionsOnDisk.slice(0, keepVersions)) {
            protectedFiles.add(keep.file);
          }
          for (const item of versionsOnDisk) {
            candidateVersionFiles.push({ file: item.file, mediaId: art.id, version: item.version });
          }
        }

        const prunedFiles: string[] = [];
        const keptFiles: string[] = [];
        let freedBytes = 0;

        for (const cand of candidateVersionFiles) {
          if (protectedFiles.has(cand.file)) {
            keptFiles.push(cand.file);
            continue;
          }
          const absPath = await assertExactContainedPath(mediaDir, path.join(mediaDir, cand.file), {
            label: `prune media "${cand.file}"`,
          });
          const st = await fs.stat(absPath).catch(() => null);
          if (!dryRun) {
            assertActive();
            await fs.rm(absPath, { force: true });
          }
          prunedFiles.push(cand.file);
          if (st) freedBytes += st.size;
        }

        return { prunedFiles: prunedFiles.sort(), keptFiles: keptFiles.sort(), freedBytes };
      },
      this.deckDir,
    );
  }

  public async resolveMediaFilePath(
    boardSlug: string | undefined,
    mediaId: string,
  ): Promise<{ absolutePath: string; artifact: MediaArtifact } | null> {
    const slug = await this.resolveBoardSlug(boardSlug);
    validateEntityId(mediaId, 'mediaId');
    const artifact = await this.readMediaById(slug, mediaId, { loadContent: false });
    if (!artifact?.filePath) return null;
    const mediaDir = await this.safeBoardFilePath(slug, 'media');
    const candidate = path.join(mediaDir, artifact.filePath);
    const absolutePath = await assertExactContainedPath(mediaDir, candidate, {
      label: `media file for "${mediaId}"`,
    });
    if (!existsSync(absolutePath)) return null;
    return { absolutePath, artifact };
  }

  public async createQuiz(
    boardSlug: string | undefined,
    input: {
      id?: string;
      title: string;
      topic?: string;
      description?: string;
      questions: QuizQuestion[];
      basedOnDecisions?: string[];
      sessionId?: string | null;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Quiz> {
    return this.mutate(boardSlug, actor, (tx) => this.createQuizUnlocked(tx, input));
  }

  /**
   * Update a quiz while preserving all existing attempts (AC7.6, D17).
   * Bumps version and records history (capped at 10). Validates jobId if linked to a refresh job.
   */
  public async updateQuiz(
    boardSlug: string | undefined,
    quizId: string,
    rawPatch: {
      title?: string;
      topic?: string;
      description?: string;
      questions?: QuizQuestion[];
      basedOnDecisions?: string[];
      jobId?: string;
      leaseToken?: string;
      note?: string;
      now?: Date;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Quiz> {
    validateEntityId(quizId, 'quizId');
    const { now: nowOpt, ...schemaPatch } = rawPatch;
    const patch = parseStrict(UpdateQuizPatchSchema.omit({ actor: true }), schemaPatch, 'quiz update');
    const nowDate = nowOpt ?? new Date();
    const now = nowDate.toISOString();

    return this.mutate(boardSlug, actor, async (tx) => {
      const existing = await this.readQuizById(tx.slug, quizId);
      if (!existing) {
        throw new NotFoundError(`Quiz "${quizId}" not found on board "${tx.slug}".`);
      }

      const activeClaim = await this.validateActiveJobClaim(
        tx.slug,
        patch.jobId,
        patch.leaseToken,
        'quiz',
        existing.id,
        nowDate.getTime(),
      );
      if (activeClaim) {
        const expectedClaimVersion = activeClaim.job.claimedBaseVersion ?? activeClaim.job.baseVersion;
        if (existing.version !== expectedClaimVersion) {
          throw new ConflictError(
            `Quiz "${existing.id}" changed from claimed version v${expectedClaimVersion} to v${existing.version}; refusing stale refresh job publication.`,
            {
              artifactId: existing.id,
              jobId: activeClaim.job.id,
              expectedVersion: expectedClaimVersion,
              currentVersion: existing.version,
            },
          );
        }
        const expectedClaimHash = activeClaim.job.claimedContentHash ?? activeClaim.job.inputContentHash;
        if (expectedClaimHash) {
          const actualQuizHash = ContextDeckStore.sha256Hex(JSON.stringify(existing.questions));
          if (actualQuizHash !== expectedClaimHash) {
            throw new ConflictError(
              `Quiz "${existing.id}" questions changed after refresh job "${activeClaim.job.id}" claimed it.`,
              {
                artifactId: existing.id,
                jobId: activeClaim.job.id,
                expectedContentHash: expectedClaimHash,
                currentContentHash: actualQuizHash,
              },
            );
          }
        }
        if (
          !patch.questions ||
          JSON.stringify(patch.questions) === JSON.stringify(existing.questions)
        ) {
          throw new ValidationError(
            'Cannot record refresh job version for quiz without updated questions.',
          );
        }
      }

      const nextVersion = existing.version + 1;
      const nextQuestions = patch.questions ?? existing.questions;
      const nextBasedOn = patch.basedOnDecisions ?? existing.basedOnDecisions;
      const ev = tx.addEvent({
        kind: 'quiz.updated',
        entityId: existing.id,
        summary: `Updated quiz "${patch.title ?? existing.title}" (v${nextVersion})`,
      });

      const versionEntry = ArtifactVersionEntrySchema.parse({
        version: nextVersion,
        updatedAt: now,
        boardRevision: ev.revision,
        actor: tx.actor,
        basedOnDecisions: nextBasedOn,
        contentHash: ContextDeckStore.sha256Hex(JSON.stringify(nextQuestions)),
        ...(activeClaim
          ? { createdByJob: activeClaim.job.id, createdByClaim: activeClaim.claimFingerprint }
          : {}),
        ...(patch.note ? { note: patch.note } : {}),
      });

      const questionsChanged =
        patch.questions !== undefined &&
        JSON.stringify(patch.questions) !== JSON.stringify(existing.questions);
      const allowedConfDecisions = [
        ...nextBasedOn,
        ...nextQuestions.flatMap((q) => q.relatedDecisionIds ?? []),
      ];

      const updated = QuizSchema.parse({
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.topic !== undefined ? { topic: patch.topic } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        questions: nextQuestions,
        // D17: Always preserve attempts across quiz updates
        attempts: existing.attempts,
        basedOnDecisions: nextBasedOn,
        version: nextVersion,
        history: appendArtifactHistory(existing, versionEntry),
        confirmations: questionsChanged
          ? {}
          : retainRelevantConfirmations(existing.confirmations, allowedConfDecisions),
        boardRevisionAtUpdate: ev.revision,
        updatedAt: now,
      });

      if (activeClaim) updated.coverage = evaluateArtifactCoverage(updated, await this.listDecisions(tx.slug)).coverage;
      const quizPath = await this.safeBoardFilePath(tx.slug, 'quizzes', `${updated.id}.quiz.json`);
      tx.stageFile(quizPath, `${JSON.stringify(updated, null, 2)}\n`);
      return updated;
    });
  }

  public async submitQuizAttempt(
    boardSlug: string | undefined,
    quizId: string,
    rawInput: {
      answers: Record<string, number | string | boolean>;
      confidence?: number;
      quizVersion?: number;
    },
    actor: Actor = { type: 'human', label: 'user' },
  ): Promise<{ quiz: Quiz; attempt: QuizAttempt }> {
    validateEntityId(quizId, 'quizId');
    const input = parseStrict(SubmitQuizAttemptInputSchema.omit({ actor: true }), rawInput, 'quiz attempt');

    return this.mutate(boardSlug, actor, async (tx) => {
      const quiz = await this.readQuizById(tx.slug, quizId);
      if (!quiz) {
        throw new NotFoundError(`Quiz "${quizId}" not found on board "${tx.slug}".`);
      }
      // R2-5: Bind submission to displayed quizVersion under the mutation lock so
      // answers from an older version can never be silently graded against newer keys.
      const currentVersion = quiz.version ?? 1;
      if (input.quizVersion !== undefined) {
        if (input.quizVersion !== currentVersion) {
          throw new ConflictError(
            `Quiz "${quiz.id}" is now at version ${currentVersion}, not version ${input.quizVersion}. Reload the quiz before submitting.`,
            {
              reason: 'quiz_version_mismatch',
              currentVersion,
              submittedVersion: input.quizVersion,
            },
          );
        }
      } else if (currentVersion > 1) {
        throw new ConflictError(
          `Quiz "${quiz.id}" is at version ${currentVersion}; quizVersion is required when submitting answers to an updated quiz.`,
          {
            reason: 'quiz_version_mismatch',
            currentVersion,
          },
        );
      }

      const quizPath = await this.safeBoardFilePath(tx.slug, 'quizzes', `${quiz.id}.quiz.json`);
      const { score, total, percentage } = scoreQuizAttempt(quiz.questions, input.answers);
      const attempt = QuizAttemptSchema.parse({
        id: shortId('att'),
        takenAt: nowIso(),
        quizVersion: currentVersion,
        score,
        total,
        percentage,
        confidence: input.confidence,
        answers: input.answers,
      });

      const updatedQuiz: Quiz = {
        ...quiz,
        attempts: [...quiz.attempts, attempt],
        updatedAt: nowIso(),
      };

      tx.stageFile(quizPath, `${JSON.stringify(updatedQuiz, null, 2)}\n`);
      tx.addEvent({
        kind: 'quiz.attempted',
        entityId: quiz.id,
        summary: `Completed quiz "${quiz.title}" — ${score}/${total} (${percentage}%)`,
      });

      return { quiz: updatedQuiz, attempt };
    });
  }

  /**
   * Record a confirmation that a stale artifact (diagram, media, or quiz) is still accurate
   * against the current superseding decision(s), WITHOUT rewriting `basedOnDecisions` (AC7.3, D14, D17).
   * Drift clears only while the latest replacement equals `againstDecisionId` (auto re-stale on next supersede).
   * Tasks are NOT refresh/confirm targets (D17).
   */
  public async getCoverageNotices(boardSlug?: string): Promise<CoverageNotice[]> {
    const snapshot = await this.getSnapshot(boardSlug);
    const notices: CoverageNotice[] = [];
    for (const [artifactType, items] of [['diagram', snapshot.diagrams], ['media', snapshot.media], ['quiz', snapshot.quizzes]] as const) {
      for (const artifact of items) {
        const evaluation = evaluateArtifactCoverage(artifact, snapshot.decisions);
        if (evaluation.gap || evaluation.outdated) notices.push({ artifactType, artifactId: artifact.id, title: artifact.title, artifactVersion: artifact.version, evaluationId: evaluation.identity, state: evaluation.outdated ? 'outdated' : 'needs_review', decisionIds: Object.keys(evaluation.coverage.evaluated), scopeTags: evaluation.coverage.scopeTags });
      }
    }
    return notices;
  }

  public async acknowledgeCoverage(boardSlug: string | undefined, artifactType: RefreshJobArtifactType, artifactId: string, evaluationId: string, scopeTags?: string[] | null): Promise<void> {
    validateEntityId(artifactId);
    return this.mutate(boardSlug, { type: 'human' }, async tx => {
      const item = artifactType === 'diagram' ? await this.readDiagramById(tx.slug, artifactId) : artifactType === 'media' ? await this.readMediaById(tx.slug, artifactId, { loadContent: true }) : await this.readQuizById(tx.slug, artifactId);
      if (!item) throw new NotFoundError('Artifact not found.');
      const decisions = await this.listDecisions(tx.slug);
      const evaluation = evaluateArtifactCoverage(item, decisions);
      if (evaluation.identity !== evaluationId) throw new ConflictError('Artifact or decisions changed since display. Reload before confirming.');
      const confirmations = { ...item.confirmations };
      const decisionMap = new Map(decisions.map(d => [d.id, d]));
      for (const id of artifactDecisionReferences(item)) {
        const current = decisionMap.get(id);
        if (current && current.status !== 'accepted') confirmations[id] = ArtifactConfirmationSchema.parse({ againstDecisionId: resolveLatestDecision(id, decisionMap)?.id ?? id, confirmedBy: 'human', actorType: 'human', confirmedAt: nowIso() });
      }
      if (scopeTags !== undefined && (scopeTags !== null && (scopeTags.length > 50 || scopeTags.some(t => typeof t !== 'string' || t.length > 100)))) throw new ValidationError('Invalid relevance scope.');
      const updated = { ...item, confirmations: scopeTags === undefined ? confirmations : item.confirmations, coverage: scopeTags === undefined ? evaluation.coverage : { ...evaluation.coverage, scopeTags, evaluated: {} } };
      const directory = artifactType === 'diagram' ? 'diagrams' : artifactType === 'media' ? 'media' : 'quizzes';
      const filename = artifactType === 'quiz' ? `${artifactId}.quiz.json` : `${artifactId}.meta.yaml`;
      const { content: _, ...meta } = updated as typeof updated & { content?: string };
      const persisted = artifactType === 'media' && !('filePath' in item && item.filePath) ? updated : meta;
      tx.stageFile(await this.safeBoardFilePath(tx.slug, directory, filename), artifactType === 'quiz' ? JSON.stringify(persisted) + '\n' : dumpYaml(persisted));
      tx.addEvent({ kind: scopeTags === undefined ? 'artifact.coverage_confirmed' : 'artifact.scope_changed', entityId: artifactId, summary: `Confirmed coverage for "${item.title}"`, details: { evaluationId, coverage: evaluation.coverage } });
    });
  }

  public async confirmArtifact(
    boardSlug: string | undefined,
    artifactType: RefreshJobArtifactType,
    artifactId: string,
    rawInput: {
      note?: string;
      decisionIds?: string[];
      artifactVersion: number;
      expectedAgainst: Record<string, string>;
      evaluationId: string;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Diagram | MediaArtifact | Quiz> {
    const validType = parseStrict(RefreshJobArtifactTypeSchema, artifactType, 'artifactType');
    validateEntityId(artifactId, 'artifactId');
    const input = parseStrict(ConfirmArtifactInputSchema.omit({ actor: true }), rawInput, 'artifact confirmation');

    return this.mutate(boardSlug, actor, async (tx) => {
      const decisions = await this.listDecisions(tx.slug);
      const decisionMap = new Map(decisions.map((d) => [d.id, d]));
      const now = nowIso();
      const actorType: 'human' | 'agent' = tx.actor.type === 'human' ? 'human' : 'agent';
      const confirmedBy =
        tx.actor.label ??
        (tx.actor.harness ? `${tx.actor.harness}${tx.actor.sessionId ? `:${tx.actor.sessionId}` : ''}` : undefined) ??
        tx.actor.sessionId ??
        actorType;

      const buildConfirmations = (
        artifact: Diagram | MediaArtifact | Quiz,
        existingConfirmations: Record<string, ArtifactConfirmation>,
        referencedDecisionIds: string[],
      ): {
        nextConfirmations: Record<string, ArtifactConfirmation>;
        confirmedAgainst: Array<{ staleId: string; againstId: string }>;
      } => {
        const currentVersion = artifact.version;
        if (evaluateArtifactCoverage(artifact, decisions).identity !== input.evaluationId) {
          throw new ConflictError('Artifact or decisions changed since display. Reload before confirming.');
        }
        // H9: Reject confirmation if the artifact changed since display
        if (currentVersion !== input.artifactVersion) {
          throw new ConflictError(
            `Artifact "${artifactId}" is now at version ${currentVersion}, not displayed version ${input.artifactVersion}. Refetch before confirming.`,
          );
        }

        const { staleIds } = evaluateDecisionStaleness(
          referencedDecisionIds,
          decisionMap,
          existingConfirmations,
        );
        const targetIds = input.decisionIds
          ? staleIds.filter((id) => input.decisionIds!.includes(id))
          : staleIds;

        // H10: Never bump board revision or append events when nothing is stale
        if (targetIds.length === 0) {
          throw new ValidationError(
            `Artifact "${artifactId}" has no stale decisions to confirm.`,
          );
        }

        const nextConfirmations: Record<string, ArtifactConfirmation> = { ...existingConfirmations };
        const confirmedAgainst: Array<{ staleId: string; againstId: string }> = [];
        const resolvedMap = new Map<string, string>();

        for (const staleId of targetIds) {
          const dec = decisionMap.get(staleId);
          if (!dec) continue;
          const latest =
            dec.status === 'superseded' ? resolveLatestDecision(dec.id, decisionMap) : dec;
          const againstId = latest?.id ?? dec.id;
          resolvedMap.set(staleId, againstId);
          nextConfirmations[staleId] = ArtifactConfirmationSchema.parse({
            againstDecisionId: againstId,
            confirmedBy,
            actorType,
            confirmedAt: now,
            note: input.note ?? '',
          });
          confirmedAgainst.push({ staleId, againstId });
        }

        if (confirmedAgainst.length === 0) {
          throw new ValidationError(
            `Artifact "${artifactId}" has no stale decisions to confirm.`,
          );
        }

        // H9: Reject if any stale decision now resolves to a newer replacement than what the caller displayed
        if (input.expectedAgainst !== undefined) {
          for (const [staleId, actualAgainstId] of resolvedMap.entries()) {
            const expectedId = input.expectedAgainst[staleId];
            if (expectedId !== actualAgainstId) {
              throw new ConflictError(
                `Stale decision "${staleId}" now resolves to "${actualAgainstId}", not expected "${expectedId ?? 'none'}". Refetch before confirming.`,
              );
            }
          }
          for (const expectedStaleId of Object.keys(input.expectedAgainst)) {
            if (!resolvedMap.has(expectedStaleId)) {
              throw new ConflictError(
                `Expected stale decision "${expectedStaleId}" is no longer pending confirmation on "${artifactId}". Refetch before confirming.`,
              );
            }
          }
        }

        return { nextConfirmations, confirmedAgainst };
      };

      if (validType === 'diagram') {
        const item = await this.readDiagramById(tx.slug, artifactId);
        if (!item) throw new NotFoundError(`Diagram "${artifactId}" not found.`);
        const { nextConfirmations, confirmedAgainst } = buildConfirmations(
          item,
          item.confirmations,
          item.basedOnDecisions,
        );
        const updated = DiagramSchema.parse({
          ...item,
          confirmations: nextConfirmations,
          updatedAt: now,
        });
        const { content: _content, ...meta } = updated;
        const metaPath = await this.safeBoardFilePath(tx.slug, 'diagrams', `${updated.id}.meta.yaml`);
        tx.stageFile(metaPath, dumpYaml(meta));
        tx.addEvent({
          kind: 'artifact.confirmed',
          entityId: updated.id,
          summary: `Confirmed diagram "${updated.title}" still accurate (${actorType}: ${confirmedBy})`,
          details: {
            artifactType: 'diagram',
            artifactId: updated.id,
            actorType,
            confirmedBy,
            confirmedAgainst,
            note: input.note ?? '',
          },
        });
        return updated;
      }

      if (validType === 'media') {
        const item = await this.readMediaById(tx.slug, artifactId, { loadContent: true });
        if (!item) throw new NotFoundError(`Media "${artifactId}" not found.`);
        const { nextConfirmations, confirmedAgainst } = buildConfirmations(
          item,
          item.confirmations,
          item.basedOnDecisions,
        );
        const updated = MediaArtifactSchema.parse({
          ...item,
          confirmations: nextConfirmations,
          updatedAt: now,
        });
        const mediaDir = await this.safeBoardFilePath(tx.slug, 'media');
        const metaPath = await assertExactContainedPath(
          mediaDir,
          path.join(mediaDir, `${updated.id}.meta.yaml`),
          { label: `media meta "${updated.id}"` },
        );
        const { content: _inlineContent, ...metaOnly } = updated;
        tx.stageFile(metaPath, dumpYaml(updated.filePath ? metaOnly : updated));
        tx.addEvent({
          kind: 'artifact.confirmed',
          entityId: updated.id,
          summary: `Confirmed ${updated.kind} "${updated.title}" still accurate (${actorType}: ${confirmedBy})`,
          details: {
            artifactType: 'media',
            artifactId: updated.id,
            actorType,
            confirmedBy,
            confirmedAgainst,
            note: input.note ?? '',
          },
        });
        return updated;
      }

      const quiz = await this.readQuizById(tx.slug, artifactId);
      if (!quiz) throw new NotFoundError(`Quiz "${artifactId}" not found.`);
      const allQuizDecs = [
        ...quiz.basedOnDecisions,
        ...quiz.questions.flatMap((q) => q.relatedDecisionIds ?? []),
      ];
      const { nextConfirmations, confirmedAgainst } = buildConfirmations(
        quiz,
        quiz.confirmations,
        allQuizDecs,
      );
      const updated = QuizSchema.parse({
        ...quiz,
        confirmations: nextConfirmations,
        updatedAt: now,
      });
      const quizPath = await this.safeBoardFilePath(tx.slug, 'quizzes', `${updated.id}.quiz.json`);
      tx.stageFile(quizPath, `${JSON.stringify(updated, null, 2)}\n`);
      tx.addEvent({
        kind: 'artifact.confirmed',
        entityId: updated.id,
        summary: `Confirmed quiz "${updated.title}" still accurate (${actorType}: ${confirmedBy})`,
        details: {
          artifactType: 'quiz',
          artifactId: updated.id,
          actorType,
          confirmedBy,
          confirmedAgainst,
          note: input.note ?? '',
        },
      });
      return updated;
    });
  }

  /**
   * Queue a refresh job for a stale artifact (diagram, media, or quiz) with active-job dedupe (AC7.4, D19).
   */
  public async createRefreshJob(
    boardSlug: string | undefined,
    rawInput: {
      artifactType: RefreshJobArtifactType;
      artifactId: string;
      reason?: string;
      evaluationId?: string;
      expectedVersion?: number;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<{ job: PublicRefreshJob; deduplicated: boolean }> {
    const input = parseStrict(CreateRefreshJobInputSchema.omit({ actor: true }), rawInput, 'refresh job');

    return this.mutate(boardSlug, actor, async (tx) => {
      if (input.evaluationId || input.expectedVersion !== undefined) {
        const artifact = input.artifactType === 'diagram' ? await this.readDiagramById(tx.slug, input.artifactId) : input.artifactType === 'media' ? await this.readMediaById(tx.slug, input.artifactId, { loadContent: true }) : await this.readQuizById(tx.slug, input.artifactId);
        if (!artifact || (input.expectedVersion !== undefined && artifact.version !== input.expectedVersion) || (input.evaluationId && evaluateArtifactCoverage(artifact, await this.listDecisions(tx.slug)).identity !== input.evaluationId)) throw new ConflictError('Artifact or decisions changed since display. Reload before queueing.');
      }
      // Dedupe active (queued or claimed) jobs per artifact (D19, R2-3: always redact lease fields)
      const existingJobs = await this.listJobsRaw(tx.slug);
      const active = existingJobs.find(
        (j) =>
          j.artifactType === input.artifactType &&
          j.artifactId === input.artifactId &&
          (j.status === 'queued' || j.status === 'claimed' || j.status === 'blocked'),
      );
      if (active) {
        if (active.status === 'blocked' && actor.type === 'human' && !!input.evaluationId) {
          const retried = RefreshJobSchema.parse({ ...active, status: 'queued', attempts: 0, blockedReason: undefined, result: null, updatedAt: nowIso() });
          tx.stageFile(await this.safeBoardFilePath(tx.slug, 'jobs', `${active.id}.yaml`), ContextDeckStore.serializeJobForDisk(retried));
          tx.addEvent({ kind: 'job.retried', entityId: active.id, summary: `Requested refresh retry ${active.id}` });
          return { job: redactJobLease(retried), deduplicated: true };
        }
        return { job: redactJobLease(active), deduplicated: true };
      }

      if (actor.type !== 'human') {
        const recent = existingJobs.find(j => j.artifactId === input.artifactId && j.artifactType === input.artifactType && Date.now() - Date.parse(j.updatedAt) < 60_000);
        if (recent) return { job: redactJobLease(recent), deduplicated: true };
      }
      const decisions = await this.listDecisions(tx.slug);
      const decisionMap = new Map(decisions.map((d) => [d.id, d]));

      let artifactTitle: string;
      let baseVersion: number;
      let basedOnDecisions: string[];
      let mediaKind: MediaKind | undefined;
      let diagramKind: DiagramKind | undefined;
      let inputFilePath: string | undefined;
      let inputContentHash: string | undefined;
      let kindLabel: string = input.artifactType;

      if (input.artifactType === 'diagram') {
        const diag = await this.readDiagramById(tx.slug, input.artifactId);
        if (!diag) throw new NotFoundError(`Diagram "${input.artifactId}" not found.`);
        artifactTitle = diag.title;
        baseVersion = diag.version;
        basedOnDecisions = diag.basedOnDecisions;
        diagramKind = diag.kind;
        inputContentHash = ContextDeckStore.sha256Hex(diag.content);
        kindLabel = `${diag.kind} diagram`;
      } else if (input.artifactType === 'media') {
        const media = await this.readMediaById(tx.slug, input.artifactId, { loadContent: true });
        if (!media) throw new NotFoundError(`Media "${input.artifactId}" not found.`);
        artifactTitle = media.title;
        baseVersion = media.version;
        basedOnDecisions = media.basedOnDecisions;
        mediaKind = media.kind;
        inputFilePath = media.filePath;
        if (media.content !== undefined) {
          inputContentHash = ContextDeckStore.sha256Hex(media.content);
        } else if (media.history.at(-1)?.contentHash) {
          inputContentHash = media.history.at(-1)?.contentHash;
        }
        kindLabel = media.kind;
      } else {
        const quiz = await this.readQuizById(tx.slug, input.artifactId);
        if (!quiz) throw new NotFoundError(`Quiz "${input.artifactId}" not found.`);
        artifactTitle = quiz.title;
        baseVersion = quiz.version;
        basedOnDecisions = [
          ...quiz.basedOnDecisions,
          ...quiz.questions.flatMap((q) => q.relatedDecisionIds ?? []),
        ];
        inputContentHash = ContextDeckStore.sha256Hex(JSON.stringify(quiz.questions));
        kindLabel = 'quiz';
      }

      const inputIdentity = ContextDeckStore.sha256Hex(JSON.stringify([input.artifactType, input.artifactId, baseVersion, inputContentHash, ContextDeckStore.computeAcceptedDecisionDigest(decisions)]));
      if (actor.type !== 'human') {
        const alreadyEvaluated = existingJobs.find(job => job.inputIdentity === inputIdentity);
        if (alreadyEvaluated) return { job: redactJobLease(alreadyEvaluated), deduplicated: true };
      }
      const { staleIds } = evaluateDecisionStaleness(basedOnDecisions, decisionMap);
      const decisionsBefore = staleIds.length > 0 ? staleIds : Array.from(new Set(basedOnDecisions));
      const decisionsNowSet = new Set<string>();
      for (const decId of decisionsBefore) {
        const latest = resolveLatestDecision(decId, decisionMap);
        if (latest) decisionsNowSet.add(latest.id);
      }
      const decisionsNow = Array.from(decisionsNowSet);

      const defaultReason =
        decisionsNow.length > 0
          ? `regenerate ${kindLabel} "${artifactTitle}" for ${decisionsNow.join(', ')}`
          : `regenerate ${kindLabel} "${artifactTitle}"`;
      const reason = input.reason?.trim() || defaultReason;

      const now = nowIso();
      const id = shortId('job');
      const job = RefreshJobSchema.parse({
        id,
        kind: 'refresh',
        inputIdentity,
        artifactType: input.artifactType,
        artifactId: input.artifactId,
        artifactTitle,
        ...(mediaKind ? { mediaKind } : {}),
        ...(diagramKind ? { diagramKind } : {}),
        reason,
        decisionsBefore,
        decisionsNow,
        baseVersion,
        ...(inputFilePath ? { inputFilePath } : {}),
        ...(inputContentHash ? { inputContentHash } : {}),
        status: actor.type === 'system' && actor.label === 'auto-backfill' && !(input.artifactType === 'diagram' && diagramKind === 'mermaid' || input.artifactType === 'media' && mediaKind === 'doc') ? 'blocked' : 'queued',
        ...(actor.type === 'system' && actor.label === 'auto-backfill' && !(input.artifactType === 'diagram' && diagramKind === 'mermaid' || input.artifactType === 'media' && mediaKind === 'doc') ? { blockedReason: 'Request a refresh to authorize this handler.' } : {}),
        claimedBy: null,
        leaseTokenHash: null,
        claimedAt: null,
        leaseExpiresAt: null,
        result: null,
        createdAt: now,
        updatedAt: now,
      });

      const jobsDir = await this.safeBoardFilePath(tx.slug, 'jobs');
      await ensureDir(jobsDir);
      const jobPath = await assertContainedPath(jobsDir, path.join(jobsDir, `${job.id}.yaml`), {
        label: `job "${job.id}"`,
      });
      tx.stageFile(jobPath, ContextDeckStore.serializeJobForDisk(job), { noClobber: true });
      tx.addEvent({
        kind: 'job.created',
        entityId: job.id,
        summary: `Refresh job waiting: ${reason}`,
        details: {
          artifactType: job.artifactType,
          artifactId: job.artifactId,
          artifactTitle: job.artifactTitle,
          decisionsBefore: job.decisionsBefore,
          decisionsNow: job.decisionsNow,
          baseVersion: job.baseVersion,
        },
      });

      return { job: redactJobLease(job), deduplicated: false };
    });
  }

  /**
   * Atomically claim a queued (or lease-expired) refresh job with a lease token and 15 min TTL (AC7.4, D19, R2-4).
   * Persists only `leaseTokenHash` on disk and returns the raw `leaseToken` once to the caller.
   */
  public async blockJob(boardSlug: string | undefined, jobId: string, reason: string): Promise<PublicRefreshJob> {
    return this.mutate(boardSlug, { type: 'system', label: 'worker-setup' }, async tx => {
      const existing = await this.readJobById(tx.slug, jobId);
      if (!existing) throw new NotFoundError('Job not found.');
      if (existing.status !== 'queued') return redactJobLease(existing);
      const updated = RefreshJobSchema.parse({ ...existing, status: 'blocked', blockedReason: reason.slice(0, 1000), updatedAt: nowIso() });
      tx.stageFile(await this.safeBoardFilePath(tx.slug, 'jobs', `${jobId}.yaml`), ContextDeckStore.serializeJobForDisk(updated));
      tx.addEvent({ kind: 'job.blocked', entityId: jobId, summary: `Refresh needs setup: ${reason}` });
      return redactJobLease(updated);
    });
  }

  public async retryJob(boardSlug: string | undefined, jobId: string): Promise<PublicRefreshJob> {
    return this.mutate(boardSlug, { type: 'human' }, async tx => {
      const existing = await this.readJobById(tx.slug, jobId);
      if (!existing) throw new NotFoundError('Job not found.');
      if (!['blocked', 'failed'].includes(existing.status)) throw new ConflictError('Only blocked or failed jobs can be retried.');
      const updated = RefreshJobSchema.parse({ ...existing, status: 'queued', attempts: 0, blockedReason: undefined, result: null, updatedAt: nowIso() });
      tx.stageFile(await this.safeBoardFilePath(tx.slug, 'jobs', `${jobId}.yaml`), ContextDeckStore.serializeJobForDisk(updated));
      tx.addEvent({ kind: 'job.retried', entityId: jobId, summary: `Requested refresh retry ${jobId}` });
      return redactJobLease(updated);
    });
  }

  public async claimJob(
    boardSlug: string | undefined,
    rawInput: {
      jobId?: string;
      artifactType?: RefreshJobArtifactType;
      mediaKind?: MediaKind;
      claimedBy: string;
      ttlMs?: number;
      now?: Date;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<ClaimedRefreshJob | null> {
    const { now: nowOpt, ...schemaInput } = rawInput;
    const input = parseStrict(ClaimJobInputSchema.omit({ actor: true }), schemaInput, 'job claim');
    const nowDate = nowOpt ?? new Date();
    const nowMs = nowDate.getTime();
    const nowStr = nowDate.toISOString();
    const ttlMs = input.ttlMs ?? DEFAULT_JOB_LEASE_TTL_MS;

    const isClaimable = (job: RefreshJob): boolean => {
      if (job.status === 'queued') return true;
      if (job.status === 'claimed' && job.leaseExpiresAt) {
        const expMs = Date.parse(job.leaseExpiresAt);
        return Number.isFinite(expMs) && expMs <= nowMs;
      }
      return false;
    };

    return this.mutate(boardSlug, actor, async (tx) => {
      let target: RefreshJob | null = null;
      if (input.jobId) {
        const found = await this.readJobById(tx.slug, input.jobId);
        if (!found) {
          throw new NotFoundError(`Refresh job "${input.jobId}" not found on board "${tx.slug}".`);
        }
        if (!isClaimable(found)) {
          throw new ConflictError(
            `Refresh job "${found.id}" cannot be claimed (status: ${found.status}, active lease until ${found.leaseExpiresAt ?? 'n/a'}).`,
          );
        }
        target = found;
      } else {
        const allJobs = await this.listJobsRaw(tx.slug);
        target =
          allJobs.find((j) => {
            if (!isClaimable(j)) return false;
            if (input.artifactType && j.artifactType !== input.artifactType) return false;
            if (input.mediaKind && j.mediaKind !== input.mediaKind) return false;
            return true;
          }) ?? null;
        if (!target) return null;
      }

      if (target.attempts >= 3) {
        const blocked = RefreshJobSchema.parse({ ...target, status: 'blocked', blockedReason: 'Retry limit reached. Inspect the handler, then request an explicit retry.', leaseTokenHash: null, leaseExpiresAt: null, updatedAt: nowStr });
        tx.stageFile(await this.safeBoardFilePath(tx.slug, 'jobs', `${target.id}.yaml`), ContextDeckStore.serializeJobForDisk(blocked));
        tx.addEvent({ kind: 'job.blocked', entityId: target.id, summary: 'Refresh retry limit reached' });
        return null;
      }
      // P2 #7: Snapshot the target artifact's current version and content hash at claim time so
      // publication under this lease ALWAYS fails closed if a human or other writer edits the artifact concurrently.
      // If the target artifact is currently corrupt on disk, fall back to the job's recorded baseVersion/hash
      // so the worker can claim the job and cleanly transition it to `failed` during setup (R2-7).
      let claimedBasedOn = target.decisionsBefore;
      let claimedBaseVersion = target.baseVersion;
      let claimedContentHash = target.inputContentHash;
      try {
        if (target.artifactType === 'diagram') {
          const diag = await this.readDiagramById(tx.slug, target.artifactId);
          if (!diag) {
            throw new NotFoundError(`Target diagram "${target.artifactId}" no longer exists.`);
          }
          claimedBasedOn = diag.basedOnDecisions;
          claimedBaseVersion = diag.version;
          claimedContentHash = ContextDeckStore.sha256Hex(diag.content);
        } else if (target.artifactType === 'media') {
          const media = await this.readMediaById(tx.slug, target.artifactId, { loadContent: true });
          if (!media) {
            throw new NotFoundError(`Target media "${target.artifactId}" no longer exists.`);
          }
          claimedBasedOn = media.basedOnDecisions;
          claimedBaseVersion = media.version;
          if (media.content !== undefined) {
            claimedContentHash = ContextDeckStore.sha256Hex(media.content);
          } else if (media.history.at(-1)?.contentHash) {
            claimedContentHash = media.history.at(-1)?.contentHash;
          }
        } else {
          const quiz = await this.readQuizById(tx.slug, target.artifactId);
          if (!quiz) {
            throw new NotFoundError(`Target quiz "${target.artifactId}" no longer exists.`);
          }
          claimedBasedOn = [...quiz.basedOnDecisions, ...quiz.questions.flatMap(q => q.relatedDecisionIds)];
          claimedBaseVersion = quiz.version;
          claimedContentHash = ContextDeckStore.sha256Hex(JSON.stringify(quiz.questions));
        }
      } catch (err) {
        if (!(err instanceof CorruptDataError)) {
          throw err;
        }
      }

      const claimDecisions = await this.listDecisions(tx.slug);
      const claimDecisionMap = new Map(claimDecisions.map(d => [d.id, d]));
      const claimReplacements = [...new Set(claimedBasedOn.map(id => resolveLatestDecision(id, claimDecisionMap)).filter(d => d?.status === 'accepted').map(d => d!.id))];
      const leaseToken = crypto.randomBytes(16).toString('hex');
      const leaseTokenHash = ContextDeckStore.sha256Hex(leaseToken);
      const leaseExpiresAt = new Date(nowMs + ttlMs).toISOString();
      const { leaseToken: _legacyToken, ...cleanTarget } = target;
      const updated = RefreshJobSchema.parse({
        ...cleanTarget,
        contextDigest: ContextDeckStore.computeAcceptedDecisionDigest(claimDecisions),
        decisionsBefore: claimedBasedOn, decisionsNow: claimReplacements,
        attempts: (target.attempts ?? 0) + 1,
        claimedBaseVersion,
        ...(claimedContentHash ? { claimedContentHash } : {}),
        status: 'claimed',
        claimedBy: input.claimedBy,
        leaseTokenHash,
        claimedAt: nowStr,
        leaseExpiresAt,
        updatedAt: nowStr,
      });

      const jobPath = await this.safeBoardFilePath(tx.slug, 'jobs', `${updated.id}.yaml`);
      tx.stageFile(jobPath, ContextDeckStore.serializeJobForDisk(updated));
      tx.addEvent({
        kind: 'job.claimed',
        entityId: updated.id,
        summary: `Claimed refresh job ${updated.id} by ${input.claimedBy}`,
      });
      return { ...redactJobLease(updated), leaseToken };
    });
  }

  /**
   * Renew an active job lease with a matching lease token (D19, R2-4).
   */
  public async renewJob(
    boardSlug: string | undefined,
    jobId: string,
    rawInput: { leaseToken: string; ttlMs?: number; now?: Date },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<ClaimedRefreshJob> {
    validateEntityId(jobId, 'jobId');
    const { now: nowOpt, ...schemaInput } = rawInput;
    const input = parseStrict(RenewJobInputSchema.omit({ actor: true }), schemaInput, 'job renew');
    const nowDate = nowOpt ?? new Date();
    const nowMs = nowDate.getTime();
    const nowStr = nowDate.toISOString();
    const ttlMs = input.ttlMs ?? DEFAULT_JOB_LEASE_TTL_MS;

    return this.mutate(boardSlug, actor, async (tx) => {
      const existing = await this.readJobById(tx.slug, jobId);
      if (!existing) {
        throw new NotFoundError(`Refresh job "${jobId}" not found on board "${tx.slug}".`);
      }
      const verifiedHash =
        existing.status === 'claimed'
          ? ContextDeckStore.verifyLeaseToken(existing, input.leaseToken)
          : null;
      if (!verifiedHash) {
        throw new ConflictError(`Invalid lease token or job "${jobId}" is not actively claimed.`);
      }
      if (existing.leaseExpiresAt && Date.parse(existing.leaseExpiresAt) <= nowMs) {
        throw new ConflictError(`Lease for refresh job "${jobId}" has already expired.`);
      }

      const { leaseToken: _legacyToken, ...cleanExisting } = existing;
      const updated = RefreshJobSchema.parse({
        ...cleanExisting,
        leaseTokenHash: verifiedHash,
        leaseExpiresAt: new Date(nowMs + ttlMs).toISOString(),
        updatedAt: nowStr,
      });
      const jobPath = await this.safeBoardFilePath(tx.slug, 'jobs', `${updated.id}.yaml`);
      tx.stageFile(jobPath, ContextDeckStore.serializeJobForDisk(updated));
      tx.addEvent({
        kind: 'job.renewed',
        entityId: updated.id,
        summary: `Renewed lease for refresh job ${updated.id}`,
      });
      return { ...redactJobLease(updated), leaseToken: input.leaseToken };
    });
  }

  /**
   * Release a claimed job back to `queued` using its lease token (D19, R2-3, R2-4).
   */
  public async releaseJob(
    boardSlug: string | undefined,
    jobId: string,
    rawInput: { leaseToken: string; reason?: string },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<PublicRefreshJob> {
    validateEntityId(jobId, 'jobId');
    const input = parseStrict(ReleaseJobInputSchema.omit({ actor: true }), rawInput, 'job release');

    return this.mutate(boardSlug, actor, async (tx) => {
      const existing = await this.readJobById(tx.slug, jobId);
      if (!existing) {
        throw new NotFoundError(`Refresh job "${jobId}" not found on board "${tx.slug}".`);
      }
      const verifiedHash =
        existing.status === 'claimed'
          ? ContextDeckStore.verifyLeaseToken(existing, input.leaseToken)
          : null;
      if (!verifiedHash) {
        throw new ConflictError(`Invalid lease token or job "${jobId}" is not claimed.`);
      }

      const { leaseToken: _legacyToken, ...cleanExisting } = existing;
      const updated = RefreshJobSchema.parse({
        ...cleanExisting,
        status: 'queued',
        claimedBy: null,
        leaseTokenHash: null,
        claimedAt: null,
        leaseExpiresAt: null,
        updatedAt: nowIso(),
      });
      const jobPath = await this.safeBoardFilePath(tx.slug, 'jobs', `${updated.id}.yaml`);
      tx.stageFile(jobPath, ContextDeckStore.serializeJobForDisk(updated));
      tx.addEvent({
        kind: 'job.released',
        entityId: updated.id,
        summary: input.reason
          ? `Released refresh job ${updated.id}: ${input.reason}`
          : `Released refresh job ${updated.id} back to queue`,
      });
      return redactJobLease(updated);
    });
  }

  /**
   * Complete (or fail) a claimed refresh job (AC7.4, D19, R2-3, R2-4).
   * When completing as `done`, strictly requires that the target artifact has a new version
   * (`version > baseVersion`) whose history entry has `createdByJob === job.id`.
   */
  public async completeJob(
    boardSlug: string | undefined,
    jobId: string,
    rawInput: {
      leaseToken: string;
      status?: 'done' | 'failed' | 'blocked';
      artifactVersion?: number;
      summary?: string;
      error?: string;
      now?: Date;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<PublicRefreshJob> {
    validateEntityId(jobId, 'jobId');
    const { now: nowOpt, ...schemaInput } = rawInput;
    const input = parseStrict(CompleteJobInputSchema.omit({ actor: true }), schemaInput, 'job complete');
    const nowDate = nowOpt ?? new Date();
    const nowMs = nowDate.getTime();
    const nowStr = nowDate.toISOString();
    const targetStatus = input.status ?? 'done';

    return this.mutate(boardSlug, actor, async (tx) => {
      const existing = await this.readJobById(tx.slug, jobId);
      if (!existing) {
        throw new NotFoundError(`Refresh job "${jobId}" not found on board "${tx.slug}".`);
      }
      const verifiedHash =
        existing.status === 'claimed'
          ? ContextDeckStore.verifyLeaseToken(existing, input.leaseToken)
          : null;
      if (!verifiedHash) {
        throw new ConflictError(`Invalid lease token or job "${jobId}" is not claimed.`);
      }
      if (existing.leaseExpiresAt && Date.parse(existing.leaseExpiresAt) <= nowMs) {
        throw new ConflictError(`Lease for refresh job "${jobId}" has expired; reclaim before completing.`);
      }

      const { leaseToken: _legacyToken, ...cleanExisting } = existing;

      if (targetStatus === 'failed' || targetStatus === 'blocked') {
        const failed = RefreshJobSchema.parse({
          ...cleanExisting,
          status: targetStatus,
          ...(targetStatus === 'blocked' ? { blockedReason: (input.error ?? 'Needs setup: inspect the handler dependencies.').slice(0, 1000) } : {}),
          leaseTokenHash: null,
          leaseExpiresAt: null,
          result: {
            ...(input.error ? { error: input.error } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
          },
          updatedAt: nowStr,
        });
        const jobPath = await this.safeBoardFilePath(tx.slug, 'jobs', `${failed.id}.yaml`);
        tx.stageFile(jobPath, ContextDeckStore.serializeJobForDisk(failed));
        tx.addEvent({
          kind: targetStatus === 'blocked' ? 'job.blocked' : 'job.failed',
          entityId: failed.id,
          summary: `Refresh job ${failed.id} ${targetStatus}${input.error ? `: ${input.error}` : ''}`,
        });
        return redactJobLease(failed);
      }

      if (existing.contextDigest && existing.contextDigest !== ContextDeckStore.computeAcceptedDecisionDigest(await this.listDecisions(tx.slug))) throw new ConflictError('Decisions changed during refresh.');

      // D19 / AC7.4 strict verification: artifact must have version > baseVersion,
      // createdByJob === job.id AND createdByClaim === fingerprint(leaseTokenHash),
      // and must have changed the underlying media file / diagram content / quiz questions.
      const expectedClaim = ContextDeckStore.computeClaimFingerprintFromHash(verifiedHash);
      let artifactVersion: number;
      let history: ArtifactVersionEntry[];
      let currentDiagram: Diagram | null = null;
      let currentMedia: MediaArtifact | null = null;
      let currentQuiz: Quiz | null = null;
      if (existing.artifactType === 'diagram') {
        const diag = await this.readDiagramById(tx.slug, existing.artifactId);
        if (!diag) throw new NotFoundError(`Target diagram "${existing.artifactId}" no longer exists.`);
        currentDiagram = diag;
        artifactVersion = diag.version;
        history = diag.history;
      } else if (existing.artifactType === 'media') {
        const media = await this.readMediaById(tx.slug, existing.artifactId, { loadContent: true });
        if (!media) throw new NotFoundError(`Target media "${existing.artifactId}" no longer exists.`);
        currentMedia = media;
        artifactVersion = media.version;
        history = media.history;
      } else {
        const quiz = await this.readQuizById(tx.slug, existing.artifactId);
        if (!quiz) throw new NotFoundError(`Target quiz "${existing.artifactId}" no longer exists.`);
        currentQuiz = quiz;
        artifactVersion = quiz.version;
        history = quiz.history;
      }

      const claimedVersion = input.artifactVersion ?? artifactVersion;
      if (artifactVersion <= existing.baseVersion || claimedVersion <= existing.baseVersion) {
        throw new ValidationError(
          `Cannot complete refresh job "${existing.id}": artifact version (${claimedVersion}) must be greater than baseVersion (${existing.baseVersion}).`,
        );
      }

      const matchingEntry = history.find(
        (h) =>
          h.version === claimedVersion &&
          h.createdByJob === existing.id &&
          h.createdByClaim === expectedClaim,
      );
      if (!matchingEntry) {
        throw new ValidationError(
          `Cannot complete refresh job "${existing.id}": artifact version ${claimedVersion} was not created by the active claim for job "${existing.id}".`,
        );
      }

      if (currentMedia) {
        const isFileBackedAv =
          (currentMedia.kind === 'video' || currentMedia.kind === 'audio') &&
          Boolean(existing.inputFilePath || currentMedia.filePath);
        if (isFileBackedAv) {
          if (!matchingEntry.filePath || matchingEntry.filePath === existing.inputFilePath) {
            throw new ValidationError(
              `Cannot complete refresh job "${existing.id}": file-backed ${currentMedia.kind} version ${claimedVersion} did not produce a new media file.`,
            );
          }
        } else if (
          currentMedia.kind === 'doc' ||
          currentMedia.kind === 'html' ||
          currentMedia.kind === 'json'
        ) {
          // R2-6: Compare contentHash unconditionally (without filePath equality gate)
          // so A -> Temp -> A and identical-file doc/html/json refreshes are always rejected.
          const currentHash =
            matchingEntry.contentHash ??
            (currentMedia.content !== undefined
              ? ContextDeckStore.sha256Hex(currentMedia.content)
              : undefined);
          if (existing.inputContentHash && currentHash === existing.inputContentHash) {
            throw new ValidationError(
              `Cannot complete refresh job "${existing.id}": ${currentMedia.kind} content is unchanged.`,
            );
          }
        }
      } else if (currentDiagram && existing.inputContentHash) {
        const currentHash =
          matchingEntry.contentHash ?? ContextDeckStore.sha256Hex(currentDiagram.content);
        if (currentHash === existing.inputContentHash) {
          throw new ValidationError(
            `Cannot complete refresh job "${existing.id}": diagram content is unchanged from base version.`,
          );
        }
      } else if (currentQuiz && existing.inputContentHash) {
        const currentHash =
          matchingEntry.contentHash ??
          ContextDeckStore.sha256Hex(JSON.stringify(currentQuiz.questions));
        if (currentHash === existing.inputContentHash) {
          throw new ValidationError(
            `Cannot complete refresh job "${existing.id}": quiz questions are unchanged from base version.`,
          );
        }
      }

      const completed = RefreshJobSchema.parse({
        ...cleanExisting,
        status: 'done',
        leaseTokenHash: null,
        leaseExpiresAt: null,
        result: {
          artifactVersion: claimedVersion,
          ...(input.summary ? { summary: input.summary } : {}),
        },
        updatedAt: nowStr,
      });
      const jobPath = await this.safeBoardFilePath(tx.slug, 'jobs', `${completed.id}.yaml`);
      tx.stageFile(jobPath, ContextDeckStore.serializeJobForDisk(completed));
      tx.addEvent({
        kind: 'job.completed',
        entityId: completed.id,
        summary: `Completed refresh job ${completed.id} (${completed.artifactType} "${completed.artifactTitle}" → v${claimedVersion})`,
        details: {
          artifactType: completed.artifactType,
          artifactId: completed.artifactId,
          artifactVersion: claimedVersion,
        },
      });
      return redactJobLease(completed);
    });
  }

  public async applyContextUpdate(
    boardSlug: string | undefined,
    rawPayload: ContextUpdatePayload,
    actor: Actor = { type: 'agent', label: 'web-chat' },
  ): Promise<{ appliedCount: number; sessionId?: string; snapshot: BoardSnapshot }> {
    const payload = parseStrict(ContextUpdatePayloadSchema, rawPayload, 'context update payload');
    const slug = await this.resolveBoardSlug(boardSlug);

    const { appliedCount, activeSessionId } = await this.mutate(slug, actor, async (tx) => {
      let count = 0;
      let currentSessionId = payload.sessionId;
      const effectiveActor: Actor = {
        ...actor,
        harness: payload.harness ?? actor.harness ?? 'web-chat',
      };

      if (payload.sessionId) {
        const sessions = await this.listSessions(tx.slug);
        const found = sessions.find((s) => s.id === payload.sessionId);
        if (found) {
          await this.updateSessionUnlocked(
            tx,
            found.id,
            { summary: payload.sessionSummary ?? found.summary },
            effectiveActor,
          );
          count += 1;
        }
      } else if (payload.sessionTitle) {
        const created = await this.registerSessionUnlocked(
          tx,
          {
            title: payload.sessionTitle,
            harness: payload.harness ?? 'grok',
            summary: payload.sessionSummary ?? '',
          },
          effectiveActor,
        );
        currentSessionId = created.id;
        count += 1;
      }

      const withSessionActor: Actor = currentSessionId
        ? { ...effectiveActor, sessionId: currentSessionId }
        : effectiveActor;

      if (payload.brief !== undefined) {
        if (payload.baseRevision === undefined) {
          throw new ValidationError(
            'Context update payload includes "brief" and requires "baseRevision" to prevent overwriting newer brief edits.',
            { field: 'baseRevision' },
          );
        }
        await this.updateBriefUnlocked(
          tx,
          payload.brief,
          { baseRevision: payload.baseRevision },
          withSessionActor,
        );
        count += 1;
      }

      if (payload.decisions && payload.decisions.length > 0) {
        const existingDecisions = await this.listDecisions(tx.slug);
        for (const dec of payload.decisions) {
          await this.recordDecisionUnlocked(
            tx,
            { ...dec, sessionId: currentSessionId },
            withSessionActor,
            existingDecisions,
          );
          count += 1;
        }
      }

      if (payload.tasks && payload.tasks.length > 0) {
        const existingTasks = await this.listTasks(tx.slug);
        for (const task of payload.tasks) {
          await this.upsertTaskUnlocked(
            tx,
            {
              ...task,
              linkedSessionIds: currentSessionId ? [currentSessionId] : undefined,
            },
            withSessionActor,
            existingTasks,
          );
          count += 1;
        }
      }

      for (const diag of payload.diagrams ?? []) {
        await this.upsertDiagramUnlocked(tx, { ...diag, sessionId: currentSessionId }, withSessionActor);
        count += 1;
      }

      for (const quiz of payload.quizzes ?? []) {
        await this.createQuizUnlocked(tx, { ...quiz, sessionId: currentSessionId }, withSessionActor);
        count += 1;
      }

      return { appliedCount: count, activeSessionId: currentSessionId };
    });

    const snapshot = await this.getSnapshot(slug);
    return { appliedCount, sessionId: activeSessionId, snapshot };
  }

  public async createAnnotation(
    boardSlug: string | undefined,
    rawInput: {
      id?: string;
      kind: AnnotationKind;
      status?: AnnotationStatus;
      lens?: string;
      selectedText?: string;
      regionLabel?: string;
      regionRect?: { x: number; y: number; width: number; height: number } | null;
      prompt: string;
      response?: string;
      runnerHarness?: string;
      targetSessionId?: string | null;
      savedToMastery?: boolean;
    },
    actor: Actor = { type: 'human', label: 'web-ui' },
  ): Promise<Annotation> {
    const input = parseStrict(
      CreateAnnotationInputSchema.omit({ actor: true, dispatch: true }),
      rawInput,
      'annotation',
    );
    return this.mutate(boardSlug, actor, async (tx) => {
      const id = input.id ? validateEntityId(input.id, 'annotationId') : shortId('ann');
      const dir = await this.safeBoardFilePath(tx.slug, 'annotations');
      await ensureDir(dir);
      const filePath = await assertExactContainedPath(dir, path.join(dir, `${id}.json`), {
        label: `annotation ${id}`,
      });
      if (input.id && existsSync(filePath)) {
        throw new ConflictError(`Annotation "${id}" already exists on board "${tx.slug}".`);
      }
      const now = nowIso();
      const annotation = AnnotationSchema.parse({
        id,
        kind: input.kind,
        status: input.status ?? (input.kind === 'note' ? 'resolved' : 'open'),
        lens: input.lens ?? 'brief',
        selectedText: input.selectedText ?? '',
        regionLabel: input.regionLabel ?? '',
        regionRect: input.regionRect ?? null,
        prompt: input.prompt,
        response: input.response ?? '',
        runnerHarness: input.runnerHarness ?? 'auto',
        targetSessionId: input.targetSessionId ?? null,
        resultingDecisionId: null,
        savedToMastery: input.savedToMastery ?? input.kind === 'question',
        createdAt: now,
        updatedAt: now,
      });
      tx.stageFile(filePath, `${JSON.stringify(annotation, null, 2)}\n`);
      // P1 #9 & P2 #16: Keep event summaries content-safe for notes (metadata only).
      tx.addEvent({
        kind: `annotation.${annotation.kind}`,
        entityId: annotation.id,
        summary:
          annotation.kind === 'note'
            ? `Added board note ${annotation.id} on ${annotation.lens}`
            : `${annotation.kind === 'question' ? 'Asked Q&A' : 'Requested change'} on ${annotation.lens}: "${annotation.prompt.slice(0, 72)}"`,
      });
      return annotation;
    });
  }

  public async updateAnnotation(
    boardSlug: string | undefined,
    annotationId: string,
    rawPatch: Omit<
      Partial<
        Pick<
          Annotation,
          'status' | 'prompt' | 'response' | 'runnerHarness' | 'resultingDecisionId' | 'savedToMastery'
        >
      >,
      never
    > & { error?: string | null },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Annotation> {
    const validId = validateEntityId(annotationId, 'annotationId');
    const patch = parseStrict(
      UpdateAnnotationPatchSchema.omit({ actor: true }),
      rawPatch,
      'annotation patch',
    );
    return this.mutate(boardSlug, actor, async (tx) => {
      const filePath = await this.safeBoardFilePath(tx.slug, 'annotations', `${validId}.json`);
      const existingRaw = await readFileStrict(filePath);
      if (existingRaw === null) {
        throw new NotFoundError(`Annotation "${validId}" not found.`);
      }
      const existing = AnnotationSchema.parse(JSON.parse(existingRaw));
      // P1 #13: Ordinary annotation PATCH cannot clear a live dispatchId without stopping its process.
      if (
        existing.status === 'running' &&
        existing.dispatchId &&
        patch.status !== undefined &&
        patch.status !== 'running'
      ) {
        throw new ConflictError(
          `Annotation "${validId}" has an active dispatch ("${existing.dispatchId}") in progress and cannot be manually transitioned via PATCH.`,
        );
      }
      // P2 #13: Freeze prompt while annotation is actively running so a response can never be
      // attached to a mutated prompt.
      if (
        existing.status === 'running' &&
        ((patch.prompt !== undefined && patch.prompt !== existing.prompt) ||
          (patch.runnerHarness !== undefined && patch.runnerHarness !== existing.runnerHarness))
      ) {
        throw new ConflictError(
          `Annotation "${validId}" is currently running and its claimed input cannot be modified until the dispatch completes.`,
        );
      }
      const nextRaw: Record<string, unknown> = {
        ...existing,
        ...patch,
        updatedAt: nowIso(),
      };
      if (patch.error === null || ('error' in patch && patch.error === undefined)) {
        delete nextRaw.error;
      }
      if (patch.status && patch.status !== 'running') {
        delete nextRaw.dispatchId;
        delete nextRaw.ownerPid;
      }
      const updated = AnnotationSchema.parse(nextRaw);
      tx.stageFile(filePath, `${JSON.stringify(updated, null, 2)}\n`);
      // P2 #16: Emit revision-bumping, content-safe events for ALL meaningful annotation edits and terminal states.
      const errorChanged = (existing.error ?? null) !== (updated.error ?? null);
      if (patch.status === 'answered' || patch.status === 'resolved') {
        tx.addEvent({
          kind: `annotation.${patch.status}`,
          entityId: updated.id,
          summary: `${patch.status === 'answered' ? 'Answered Q&A' : 'Resolved change request'} ${updated.id}`,
        });
      } else if (patch.status === 'error') {
        tx.addEvent({
          kind: 'annotation.failed',
          entityId: updated.id,
          summary: `Annotation ${updated.id} dispatch failed`,
        });
      } else if (
        (patch.prompt !== undefined && patch.prompt !== existing.prompt) ||
        (patch.response !== undefined && patch.response !== existing.response) ||
        (patch.runnerHarness !== undefined && patch.runnerHarness !== existing.runnerHarness) ||
        errorChanged ||
        (patch.resultingDecisionId !== undefined &&
          patch.resultingDecisionId !== existing.resultingDecisionId) ||
        (patch.savedToMastery !== undefined && patch.savedToMastery !== existing.savedToMastery) ||
        (patch.status !== undefined && patch.status !== existing.status)
      ) {
        tx.addEvent({
          kind: 'annotation.updated',
          entityId: updated.id,
          summary: `Updated annotation ${updated.id} on ${updated.lens}`,
        });
      }
      return updated;
    });
  }

  /**
   * Atomically claim a dispatch attempt for a question/change_request annotation under the workspace lock (P2 #13, Round 2 P1 #4).
   * - If a dispatch is already running and its owner process is alive (or its runner process group is still
   *   pending termination confirmation), returns `{ claimed: false, alreadyCompleted: false, annotation, dispatchId }`.
   * - If the annotation is already `answered`/`resolved` (or `attemptKey` matches `lastCompletedAttemptKey`)
   *   and `force !== true`, returns `{ claimed: false, alreadyCompleted: true, annotation, dispatchId: '' }`
   *   so HTTP retries after completion never re-execute a change request.
   * - If the previous owner process died, confirms any detached runner process group (`runnerPid`) has
   *   terminated before allowing a fresh claim.
   */
  public async claimAnnotationDispatch(
    boardSlug: string | undefined,
    annotationId: string,
    options: { runnerHarness?: string; attemptKey?: string; force?: boolean } = {},
    actor: Actor = { type: 'system', label: 'runner-dispatch' },
  ): Promise<{
    claimed: boolean;
    alreadyCompleted?: boolean;
    annotation: Annotation;
    dispatchId: string;
  }> {
    const validId = validateEntityId(annotationId, 'annotationId');
    return this.mutate(boardSlug, actor, async (tx) => {
      const filePath = await this.safeBoardFilePath(tx.slug, 'annotations', `${validId}.json`);
      const existingRaw = await readFileStrict(filePath);
      if (existingRaw === null) {
        throw new NotFoundError(`Annotation "${validId}" not found.`);
      }
      const existing = AnnotationSchema.parse(JSON.parse(existingRaw));
      if (existing.kind === 'note') {
        throw new ValidationError('Board notes cannot be dispatched to a local runner.');
      }
      const requestedKey = options.attemptKey?.trim();
      if (options.force && !requestedKey) {
        throw new ValidationError('An intentional rerun requires a fresh attemptKey.');
      }
      if (!requestedKey && (existing.lastCompletedAttemptKey || existing.completedAttemptKeys.length)) {
        return { claimed: false, alreadyCompleted: true, annotation: existing, dispatchId: '' };
      }
      if (requestedKey && (existing.completedAttemptKeys.includes(requestedKey) ||
          existing.lastCompletedAttemptKey === requestedKey)) {
        return { claimed: false, alreadyCompleted: true, annotation: existing, dispatchId: '' };
      }
      if (existing.status === 'running' && existing.dispatchId) {
        if (!this.isAnnotationDispatchOwnerStaleSync(existing)) {
          return {
            claimed: false,
            alreadyCompleted: false,
            annotation: existing,
            dispatchId: existing.dispatchId,
          };
        }
        // Owner HTTP server crashed, PID was reused, OR previous supervisor hit post-kill deadline with
        // an unconfirmed process group: verify/stop any locally tracked runner process group before reclaiming!
        const safeToReclaim = await this.ensureOrphanedDispatchStopped(
          tx.slug,
          existing.id,
          existing.kind,
          existing.dispatchId,
          existing.ownerPid,
        );
        if (!safeToReclaim) {
          return {
            claimed: false,
            alreadyCompleted: false,
            annotation: existing,
            dispatchId: existing.dispatchId,
          };
        }
      } else if (!options.force) {
        if (existing.status === 'answered' || existing.status === 'resolved') {
          if (!options.attemptKey || options.attemptKey === existing.lastCompletedAttemptKey) {
            return {
              claimed: false,
              alreadyCompleted: true,
              annotation: existing,
              dispatchId: '',
            };
          }
        } else if (
          options.attemptKey &&
          existing.lastCompletedAttemptKey &&
          options.attemptKey === existing.lastCompletedAttemptKey
        ) {
          return {
            claimed: false,
            alreadyCompleted: true,
            annotation: existing,
            dispatchId: '',
          };
        }
      }

      const dispatchId = shortId('dsp');
      const attemptKey = options.attemptKey?.trim() || dispatchId;
      const nextRaw: Record<string, unknown> = {
        ...existing,
        status: 'running',
        dispatchId,
        attemptKey,
        ownerPid: process.pid,
        runnerHarness: options.runnerHarness ?? existing.runnerHarness,
        updatedAt: nowIso(),
      };
      delete nextRaw.error;
      const updated = AnnotationSchema.parse(nextRaw);
      tx.stageFile(filePath, `${JSON.stringify(updated, null, 2)}\n`);
      tx.addEvent({
        kind: 'annotation.dispatched',
        entityId: updated.id,
        summary: `Dispatched annotation ${updated.id} (${updated.runnerHarness})`,
      });
      return { claimed: true, alreadyCompleted: false, annotation: updated, dispatchId };
    });
  }

  /**
   * Complete an active annotation dispatch attempt ONLY if `dispatchId` still matches the claimed attempt (P2 #13).
   * When `processConfirmedStopped === false` (P1 #4), keeps the annotation `running` with its `dispatchId`
   * and preserves the user-private local dispatch recovery record marked `terminationPending` so no duplicate
   * concurrent run can start until the process group is confirmed dead.
   */
  public async completeAnnotationDispatch(
    boardSlug: string | undefined,
    annotationId: string,
    input: {
      dispatchId: string;
      status: 'answered' | 'resolved' | 'error';
      response?: string;
      error?: string | null;
      runnerHarness?: string;
      savedToMastery?: boolean;
      processConfirmedStopped?: boolean;
    },
    actor: Actor = DEFAULT_ACTOR,
  ): Promise<Annotation> {
    const validId = validateEntityId(annotationId, 'annotationId');
    const processConfirmedStopped = input.processConfirmedStopped !== false;
    if (!processConfirmedStopped) {
      this.markLocalDispatchTerminationPendingSync(input.dispatchId);
    }
    const result = await this.mutate(boardSlug, actor, async (tx) => {
      const filePath = await this.safeBoardFilePath(tx.slug, 'annotations', `${validId}.json`);
      const existingRaw = await readFileStrict(filePath);
      if (existingRaw === null) {
        throw new NotFoundError(`Annotation "${validId}" not found.`);
      }
      const existing = AnnotationSchema.parse(JSON.parse(existingRaw));
      if (existing.dispatchId !== input.dispatchId) {
        throw new ConflictError(
          `Annotation "${validId}" dispatch "${input.dispatchId}" is no longer active (current: ${existing.dispatchId ?? 'none'}).`,
        );
      }
      if (!processConfirmedStopped) {
        const pendingRaw: Record<string, unknown> = {
          ...existing,
          status: 'running',
          error:
            input.error ??
            'Runner process group termination was not confirmed after shutdown/timeout; retaining recovery ownership.',
          ...(input.response !== undefined ? { response: input.response } : {}),
          ...(input.runnerHarness !== undefined ? { runnerHarness: input.runnerHarness } : {}),
          updatedAt: nowIso(),
        };
        const updatedPending = AnnotationSchema.parse(pendingRaw);
        tx.stageFile(filePath, `${JSON.stringify(updatedPending, null, 2)}\n`);
        tx.addEvent({
          kind: 'annotation.updated',
          entityId: updatedPending.id,
          summary: `Annotation ${updatedPending.id} dispatch termination pending`,
        });
        return updatedPending;
      }

      const nextRaw: Record<string, unknown> = {
        ...existing,
        status: input.status,
        lastCompletedAttemptKey: existing.attemptKey ?? input.dispatchId,
        completedAttemptKeys: [...new Set([
          ...existing.completedAttemptKeys,
          ...(existing.lastCompletedAttemptKey ? [existing.lastCompletedAttemptKey] : []),
          existing.attemptKey ?? input.dispatchId,
        ])],
        ...(input.response !== undefined ? { response: input.response } : {}),
        ...(input.runnerHarness !== undefined ? { runnerHarness: input.runnerHarness } : {}),
        ...(input.savedToMastery !== undefined ? { savedToMastery: input.savedToMastery } : {}),
        updatedAt: nowIso(),
      };
      delete nextRaw.dispatchId;
      delete nextRaw.attemptKey;
      delete nextRaw.ownerPid;
      if (input.error === null || input.error === undefined) {
        delete nextRaw.error;
      } else {
        nextRaw.error = input.error;
      }
      const updated = AnnotationSchema.parse(nextRaw);
      tx.stageFile(filePath, `${JSON.stringify(updated, null, 2)}\n`);
      tx.addEvent({
        kind: input.status === 'error' ? 'annotation.failed' : `annotation.${input.status}`,
        entityId: updated.id,
        summary:
          input.status === 'error'
            ? `Annotation ${updated.id} dispatch failed`
            : `${input.status === 'answered' ? 'Answered Q&A' : 'Resolved change request'} ${updated.id}`,
      });
      return updated;
    });
    if (processConfirmedStopped) {
      await this.clearLocalDispatchRecord(input.dispatchId);
    }
    return result;
  }

  public async deleteAnnotation(
    boardSlug: string | undefined,
    annotationId: string,
    actor: Actor = { type: 'human', label: 'web-ui' },
  ): Promise<void> {
    const validId = validateEntityId(annotationId, 'annotationId');
    await this.mutate(boardSlug, actor, async (tx) => {
      const filePath = await this.safeBoardFilePath(tx.slug, 'annotations', `${validId}.json`);
      const existingRaw = await readFileStrict(filePath);
      if (existingRaw === null) {
        throw new NotFoundError(`Annotation "${validId}" not found.`);
      }
      // Round 7 P1: Refuse to delete an annotation while an active dispatch is running (or an
      // orphaned change_request cannot be confirmed stopped), preventing delete+recreate races.
      const existing = AnnotationSchema.safeParse(JSON.parse(existingRaw));
      if (existing.success && existing.data.status === 'running' && existing.data.dispatchId) {
        if (!this.isAnnotationDispatchOwnerStaleSync(existing.data)) {
          throw new ConflictError(
            `Annotation "${validId}" has an active dispatch ("${existing.data.dispatchId}") in progress and cannot be deleted until it completes.`,
          );
        }
        const safeToDelete = await this.ensureOrphanedDispatchStopped(
          tx.slug,
          existing.data.id,
          existing.data.kind,
          existing.data.dispatchId,
          existing.data.ownerPid,
        );
        if (!safeToDelete) {
          throw new ConflictError(
            `Annotation "${validId}" has an orphaned dispatch ("${existing.data.dispatchId}") whose process could not be confirmed stopped.`,
          );
        }
      }
      tx.stageDelete(filePath);
      tx.addEvent({
        kind: 'annotation.deleted',
        entityId: validId,
        summary: `Deleted annotation ${validId}`,
      });
    });
  }

  public async createUploadTempFilePath(boardSlug: string | undefined): Promise<{
    slug: string;
    mediaDir: string;
    tmpPath: string;
  }> {
    const slug = await this.resolveBoardSlug(boardSlug);
    await this.readBoardConfig(slug);
    const mediaDir = await this.safeBoardFilePath(slug, 'media');
    await ensureDir(mediaDir);
    const tmpPath = path.join(mediaDir, `.tmp-upload-${crypto.randomBytes(8).toString('hex')}`);
    return { slug, mediaDir, tmpPath };
  }

  public watch(
    onChange: (boardSlug: string | null, changedPath: string) => void,
    options: WatchOptions = {},
  ): FSWatcher {
    const { scope = 'all', debounceMs = 150 } = options;
    const timers = new Map<string, NodeJS.Timeout>();

    const isIgnoredPath = (filePath: string): boolean => {
      const rel = path.relative(this.deckDir, filePath);
      const segments = rel.split(path.sep);
      for (const seg of segments) {
        if (
          seg === '.runtime' ||
          seg === '.cache' ||
          seg.startsWith('.lock') ||
          seg.includes('.tmp') ||
          seg === 'LIVE_CONTEXT.md' ||
          /^LIVE_CONTEXT\.[^/]+\.md$/.test(seg)
        ) {
          return true;
        }
      }
      if (scope === 'board-configs') {
        const boardsRel = path.relative(this.boardsDir, filePath);
        if (boardsRel.startsWith('..') || path.isAbsolute(boardsRel)) {
          return filePath !== this.boardsDir && filePath !== this.deckDir;
        }
        const parts = boardsRel.split(path.sep).filter(Boolean);
        if (parts.length === 1) return false;
        if (parts.length === 2 && parts[1] === 'board.yaml') return false;
        if (parts.length > 0) return true;
      }
      return false;
    };

    const watchRoot = scope === 'board-configs' ? this.boardsDir : this.deckDir;
    const watcher = chokidar.watch(watchRoot, {
      ignoreInitial: true,
      depth: scope === 'board-configs' ? 2 : undefined,
      ignored: isIgnoredPath,
    });

    const trigger = (filePath: string) => {
      if (isIgnoredPath(filePath)) return;
      const rel = path.relative(this.boardsDir, filePath);
      const parts = rel.split(path.sep);
      const slug = parts.length > 0 && parts[0] && !parts[0].startsWith('..') ? parts[0] : null;
      // Round 2 P2 #5: Give board.yaml its own debounce bucket so sibling writes (e.g. jobs.json)
      // in the same debounce window cannot suppress a committed board.yaml notification.
      const isBoardYaml = path.basename(filePath) === 'board.yaml';
      const key = `${slug ?? '__workspace__'}:${isBoardYaml ? 'board.yaml' : 'other'}`;
      const existing = timers.get(key);
      if (existing) clearTimeout(existing);
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          onChange(slug, filePath);
        }, debounceMs),
      );
    };

    watcher.on('add', trigger).on('change', trigger).on('unlink', trigger);
    const origClose = watcher.close.bind(watcher);
    watcher.close = async () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      await origClose();
    };
    return watcher;
  }
}
