import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ExtraRepo, RepoMetrics } from './schema.js';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
  '.contextdeck',
  '.cache',
  'out',
  'target',
  'vendor',
]);

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.py': 'Python',
  '.rs': 'Rust',
  '.go': 'Go',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.c': 'C',
  '.h': 'C/C++',
  '.hpp': 'C++',
  '.css': 'CSS',
  '.html': 'HTML',
  '.sql': 'SQL',
  '.sh': 'Shell',
  '.md': 'Markdown',
  '.json': 'JSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
};

export interface ScannedFileSummary {
  relPath: string;
  loc: number;
  lang: string;
  exports: string[];
  changedOnBranch?: boolean;
}

export interface RepoScanOptions {
  scopePaths?: string[];
  extraRepos?: ExtraRepo[];
  baseBranch?: string;
  maxFiles?: number;
}

export interface RepoScanResult {
  repoPath: string;
  repoName: string;
  scopePaths: string[];
  extraRepos: ExtraRepo[];
  baseBranch?: string;
  branch: string;
  headSha: string;
  branchChangedFiles: string[];
  metrics: RepoMetrics;
  topDirectories: Array<{ dir: string; files: number; loc: number; sampleFiles: string[] }>;
  keyFiles: ScannedFileSummary[];
  readmeExcerpt: string;
  packageSummary: string;
  recentDiffSummary: string;
}

async function git(repoPath: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoPath, ...args], {
      maxBuffer: 4 * 1024 * 1024,
      timeout: 8000,
    });
    return stdout.trimEnd();
  } catch {
    return '';
  }
}

function normalizeScopePaths(raw?: string[]): string[] {
  if (!raw?.length) return [];
  const out: string[] = [];
  for (const p of raw) {
    const cleaned = p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
    if (!cleaned || cleaned === '.' || cleaned.includes('..')) continue;
    if (!out.includes(cleaned)) out.push(cleaned);
  }
  return out;
}

function extractSymbols(content: string): string[] {
  const symbols: string[] = [];
  const patterns = [
    /export\s+(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z0-9_]+)/g,
    /^(?:def|class)\s+([A-Za-z0-9_]+)/gm,
    /^(?:pub\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z0-9_]+)/gm,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[1] && !symbols.includes(m[1])) symbols.push(m[1]);
      if (symbols.length >= 8) return symbols;
    }
  }
  return symbols;
}

async function detectBaseRef(repoPath: string, explicit?: string): Promise<string | undefined> {
  if (explicit) {
    const ok = await git(repoPath, ['rev-parse', '--verify', '--quiet', explicit]);
    if (ok) return explicit;
  }
  for (const candidate of ['origin/main', 'main', 'origin/master', 'master']) {
    const ok = await git(repoPath, ['rev-parse', '--verify', '--quiet', candidate]);
    if (ok) return candidate;
  }
  return undefined;
}

export async function scanRepository(rawRepoPath: string, options: RepoScanOptions = {}): Promise<RepoScanResult> {
  const repoPath = await fs.realpath(path.resolve(rawRepoPath));
  const repoName = path.basename(repoPath);
  const scopePaths = normalizeScopePaths(options.scopePaths);
  const maxFiles = options.maxFiles ?? 2000;

  const extraRepos: ExtraRepo[] = [];
  for (const er of options.extraRepos ?? []) {
    const canon = await fs.realpath(path.resolve(er.path)).catch(() => null);
    if (canon) {
      extraRepos.push({ path: canon, scopePaths: normalizeScopePaths(er.scopePaths) });
    }
  }

  const pathSpec = scopePaths.length > 0 ? ['--', ...scopePaths] : [];
  const baseRef = await detectBaseRef(repoPath, options.baseBranch);

  const [branchRaw, headShaRaw, logRaw, statusRaw, diffStatRaw, branchChangedRaw] = await Promise.all([
    git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repoPath, ['rev-parse', 'HEAD']),
    git(repoPath, ['log', '-n', '14', '--pretty=format:%h%x1f%s%x1f%an%x1f%cs', ...pathSpec]),
    git(repoPath, ['status', '--short', ...pathSpec]),
    git(repoPath, ['log', '-n', '5', '--stat', '--oneline', ...pathSpec]),
    baseRef ? git(repoPath, ['diff', '--name-only', `${baseRef}...HEAD`, ...pathSpec]) : Promise.resolve(''),
  ]);

  const branch = branchRaw.trim() || 'main';
  const headSha = headShaRaw.trim() || '0000000';

  const recentCommits = logRaw
    ? logRaw.split('\n').filter(Boolean).map((line) => {
        const [sha = '', subject = '', author = '', date = ''] = line.split('\x1f');
        return { sha, subject, author, date };
      })
    : [];

  const dirtyFiles = statusRaw
    ? statusRaw
        .split('\n')
        .filter(Boolean)
        .map((l) => l.replace(/^\s*[MADRCU?!]{1,2}\s+/, '').trim())
        .slice(0, 40)
    : [];

  const branchChangedSet = new Set<string>(
    [
      ...(branchChangedRaw ? branchChangedRaw.split('\n').filter(Boolean) : []),
      ...dirtyFiles,
    ].map((f) => f.trim()).filter(Boolean),
  );

  const langMap = new Map<string, { files: number; loc: number }>();
  const dirMap = new Map<string, { files: number; loc: number; sampleFiles: string[] }>();
  const keyFiles: ScannedFileSummary[] = [];
  const seenFiles = new Set<string>();

  let fileCount = 0;
  let totalLoc = 0;

  async function ingestFile(root: string, absFile: string, displayPrefix = '', isChanged = false): Promise<void> {
    if (fileCount >= maxFiles) return;
    const rel = path.relative(root, absFile).replace(/\\/g, '/');
    const displayPath = displayPrefix ? `${displayPrefix}/${rel}` : rel;
    if (seenFiles.has(displayPath)) return;

    const ext = path.extname(absFile).toLowerCase();
    const lang = EXT_TO_LANG[ext];
    if (!lang) return;
    const st = await fs.stat(absFile).catch(() => null);
    if (!st || !st.isFile() || st.size > 512 * 1024) return;
    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    const loc = content ? content.split('\n').length : 0;

    seenFiles.add(displayPath);
    fileCount++;
    totalLoc += loc;

    const langAcc = langMap.get(lang) ?? { files: 0, loc: 0 };
    langAcc.files++;
    langAcc.loc += loc;
    langMap.set(lang, langAcc);

    const parts = displayPath.split('/');
    const bucket =
      parts.length >= 3 && (parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'src' || displayPrefix)
        ? `${parts[0]}/${parts[1]}`
        : parts.length >= 2
          ? parts[0]!
          : '(root)';
    const dirAcc = dirMap.get(bucket) ?? { files: 0, loc: 0, sampleFiles: [] };
    dirAcc.files++;
    dirAcc.loc += loc;
    if (dirAcc.sampleFiles.length < 6 && !displayPath.includes('.test.') && !displayPath.includes('.spec.')) {
      dirAcc.sampleFiles.push(displayPath);
    }
    dirMap.set(bucket, dirAcc);

    if (
      ['TypeScript', 'JavaScript', 'Python', 'Rust', 'Go', 'C++', 'C', 'C/C++'].includes(lang) &&
      !displayPath.includes('.test.') &&
      !displayPath.includes('.spec.') &&
      !displayPath.includes('__tests__')
    ) {
      keyFiles.push({
        relPath: displayPath,
        loc,
        lang,
        exports: extractSymbols(content),
        ...(isChanged ? { changedOnBranch: true } : {}),
      });
    }
  }

  async function walk(root: string, dir: string, depth: number, displayPrefix = ''): Promise<void> {
    if (depth > 8 || fileCount >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (fileCount >= maxFiles) return;
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        if (entry.name !== '.github') continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(root, full, depth + 1, displayPrefix);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        await ingestFile(root, full, displayPrefix, !displayPrefix && branchChangedSet.has(rel));
      }
    }
  }

  // 1) PRIORITY PASS: Always ingest branch-changed & dirty files FIRST so monorepos NEVER drop active branch work!
  for (const rel of branchChangedSet) {
    const abs = path.resolve(repoPath, rel);
    if (abs.startsWith(repoPath + path.sep)) {
      await ingestFile(repoPath, abs, '', true);
    }
  }

  // 2) Walk scoped paths (when configured) OR repo root
  if (scopePaths.length > 0) {
    for (const sp of scopePaths) {
      const target = path.resolve(repoPath, sp);
      if (!target.startsWith(repoPath + path.sep) && target !== repoPath) continue;
      const st = await fs.stat(target).catch(() => null);
      if (!st) continue;
      if (st.isFile()) await ingestFile(repoPath, target, '', branchChangedSet.has(sp));
      else if (st.isDirectory()) await walk(repoPath, target, 0, '');
    }
  } else {
    await walk(repoPath, repoPath, 0, '');
  }

  // 3) Multi-repo support: scan companion extraRepos (e.g. deployment-configs alongside main monorepo)
  const extraDiffParts: string[] = [];
  for (const extra of extraRepos) {
    const prefix = path.basename(extra.path);
    const extraPathSpec = extra.scopePaths.length > 0 ? ['--', ...extra.scopePaths] : [];
    const extraDiff = await git(extra.path, ['log', '-n', '3', '--stat', '--oneline', ...extraPathSpec]);
    if (extraDiff) extraDiffParts.push(`[${prefix}]\n${extraDiff}`);
    if (extra.scopePaths.length > 0) {
      for (const sp of extra.scopePaths) {
        const target = path.resolve(extra.path, sp);
        if (!target.startsWith(extra.path + path.sep) && target !== extra.path) continue;
        const st = await fs.stat(target).catch(() => null);
        if (st?.isFile()) await ingestFile(extra.path, target, prefix, false);
        else if (st?.isDirectory()) await walk(extra.path, target, 0, prefix);
      }
    } else {
      await walk(extra.path, extra.path, 0, prefix);
    }
  }

  // Prioritize branch-changed files first, then largest implementation files
  keyFiles.sort((a, b) => {
    if (Boolean(a.changedOnBranch) !== Boolean(b.changedOnBranch)) {
      return a.changedOnBranch ? -1 : 1;
    }
    return b.loc - a.loc;
  });

  // Read README from first scoped path if present, falling back to repo root
  const readmeCandidates = [
    ...scopePaths.map((sp) => path.join(repoPath, sp, 'README.md')),
    path.join(repoPath, 'README.md'),
  ];
  let readmeExcerpt = '';
  for (const candidate of readmeCandidates) {
    const content = await fs.readFile(candidate, 'utf8').catch(() => '');
    if (content) {
      readmeExcerpt = content.slice(0, 3500);
      break;
    }
  }

  const pkgCandidates = [
    ...scopePaths.map((sp) => path.join(repoPath, sp, 'package.json')),
    path.join(repoPath, 'package.json'),
  ];
  let packageSummary = '';
  for (const candidate of pkgCandidates) {
    const content = await fs.readFile(candidate, 'utf8').catch(() => '');
    if (content) {
      packageSummary = content.slice(0, 1800);
      break;
    }
  }

  const languages = [...langMap.entries()]
    .map(([name, v]) => ({ name, files: v.files, loc: v.loc }))
    .sort((a, b) => b.loc - a.loc)
    .slice(0, 8);

  const topDirectories = [...dirMap.entries()]
    .map(([dir, v]) => ({ dir, ...v }))
    .sort((a, b) => b.loc - a.loc)
    .slice(0, 12);

  const combinedDiff = [diffStatRaw, ...extraDiffParts].filter(Boolean).join('\n\n').slice(0, 3500);

  return {
    repoPath,
    repoName,
    scopePaths,
    extraRepos,
    ...(baseRef ? { baseBranch: baseRef } : {}),
    branch,
    headSha,
    branchChangedFiles: [...branchChangedSet].slice(0, 50),
    metrics: {
      fileCount,
      totalLoc,
      languages,
      recentCommits,
      dirtyFiles,
    },
    topDirectories,
    keyFiles: keyFiles.slice(0, 40),
    readmeExcerpt,
    packageSummary,
    recentDiffSummary: combinedDiff,
  };
}

export async function readRepoFileSnippet(
  repoPath: string,
  relPath: string,
  maxLines = 90,
  extraRepos: ExtraRepo[] = [],
): Promise<{ path: string; content: string; totalLines: number } | null> {
  // Check primary repo first
  const candidates: Array<{ root: string; innerRel: string }> = [{ root: repoPath, innerRel: relPath }];
  // Check companion extraRepos prefixed by `<repoName>/...`
  for (const er of extraRepos) {
    const prefix = path.basename(er.path) + '/';
    if (relPath.startsWith(prefix)) {
      candidates.unshift({ root: er.path, innerRel: relPath.slice(prefix.length) });
    }
  }

  for (const { root, innerRel } of candidates) {
    const canonicalRoot = await fs.realpath(path.resolve(root)).catch(() => null);
    if (!canonicalRoot) continue;
    const candidate = path.resolve(canonicalRoot, innerRel);
    const canonicalFile = await fs.realpath(candidate).catch(() => null);
    if (!canonicalFile || !canonicalFile.startsWith(canonicalRoot + path.sep)) continue;
    const raw = await fs.readFile(canonicalFile, 'utf8').catch(() => null);
    if (raw === null) continue;
    const lines = raw.split('\n');
    return {
      path: relPath,
      content: lines.slice(0, maxLines).join('\n'),
      totalLines: lines.length,
    };
  }
  return null;
}
