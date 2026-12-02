import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RepoMetrics } from './schema.js';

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
}

export interface RepoScanResult {
  repoPath: string;
  repoName: string;
  branch: string;
  headSha: string;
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
    return stdout.trim();
  } catch {
    return '';
  }
}

function extractSymbols(content: string): string[] {
  const symbols: string[] = [];
  const patterns = [
    /export\s+(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z0-9_]+)/g,
    /^(?:def|class)\s+([A-Za-z0-9_]+)/gm,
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

export async function scanRepository(rawRepoPath: string): Promise<RepoScanResult> {
  const repoPath = await fs.realpath(path.resolve(rawRepoPath));
  const repoName = path.basename(repoPath);

  const [branchRaw, headShaRaw, logRaw, statusRaw, diffStatRaw] = await Promise.all([
    git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repoPath, ['rev-parse', 'HEAD']),
    git(repoPath, ['log', '-n', '14', '--pretty=format:%h%x1f%s%x1f%an%x1f%cs']),
    git(repoPath, ['status', '--short']),
    git(repoPath, ['log', '-n', '5', '--stat', '--oneline']),
  ]);

  const branch = branchRaw || 'main';
  const headSha = headShaRaw || '0000000';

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
        .slice(0, 30)
    : [];

  const langMap = new Map<string, { files: number; loc: number }>();
  const dirMap = new Map<string, { files: number; loc: number; sampleFiles: string[] }>();
  const keyFiles: ScannedFileSummary[] = [];

  let fileCount = 0;
  let totalLoc = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6 || fileCount > 1500) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        if (entry.name !== '.github') continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const lang = EXT_TO_LANG[ext];
        if (!lang) continue;
        const rel = path.relative(repoPath, full);
        const st = await fs.stat(full).catch(() => null);
        if (!st || st.size > 512 * 1024) continue;
        const content = await fs.readFile(full, 'utf8').catch(() => '');
        const loc = content ? content.split('\n').length : 0;

        fileCount++;
        totalLoc += loc;

        const langAcc = langMap.get(lang) ?? { files: 0, loc: 0 };
        langAcc.files++;
        langAcc.loc += loc;
        langMap.set(lang, langAcc);

        const parts = rel.split(path.sep);
        const bucket = parts.length >= 3 && (parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'src')
          ? `${parts[0]}/${parts[1]}`
          : parts.length >= 2
            ? parts[0]
            : '(root)';
        const dirAcc = dirMap.get(bucket) ?? { files: 0, loc: 0, sampleFiles: [] };
        dirAcc.files++;
        dirAcc.loc += loc;
        if (dirAcc.sampleFiles.length < 6 && !rel.includes('.test.') && !rel.includes('.spec.')) {
          dirAcc.sampleFiles.push(rel);
        }
        dirMap.set(bucket, dirAcc);

        if (
          ['TypeScript', 'JavaScript', 'Python', 'Rust', 'Go'].includes(lang) &&
          !rel.includes('.test.') &&
          !rel.includes('.spec.') &&
          !rel.includes('__tests__')
        ) {
          keyFiles.push({
            relPath: rel,
            loc,
            lang,
            exports: extractSymbols(content),
          });
        }
      }
    }
  }

  await walk(repoPath, 0);

  keyFiles.sort((a, b) => b.loc - a.loc);

  const readmeExcerpt = await fs
    .readFile(path.join(repoPath, 'README.md'), 'utf8')
    .then((s) => s.slice(0, 3500))
    .catch(() => '');

  const packageSummary = await fs
    .readFile(path.join(repoPath, 'package.json'), 'utf8')
    .then((s) => s.slice(0, 1800))
    .catch(() => '');

  const languages = [...langMap.entries()]
    .map(([name, v]) => ({ name, files: v.files, loc: v.loc }))
    .sort((a, b) => b.loc - a.loc)
    .slice(0, 8);

  const topDirectories = [...dirMap.entries()]
    .map(([dir, v]) => ({ dir, ...v }))
    .sort((a, b) => b.loc - a.loc)
    .slice(0, 12);

  return {
    repoPath,
    repoName,
    branch,
    headSha,
    metrics: {
      fileCount,
      totalLoc,
      languages,
      recentCommits,
      dirtyFiles,
    },
    topDirectories,
    keyFiles: keyFiles.slice(0, 35),
    readmeExcerpt,
    packageSummary,
    recentDiffSummary: diffStatRaw.slice(0, 3000),
  };
}

export async function readRepoFileSnippet(
  repoPath: string,
  relPath: string,
  maxLines = 90,
): Promise<{ path: string; content: string; totalLines: number } | null> {
  const canonicalRoot = await fs.realpath(path.resolve(repoPath)).catch(() => null);
  if (!canonicalRoot) return null;
  const candidate = path.resolve(canonicalRoot, relPath);
  const canonicalFile = await fs.realpath(candidate).catch(() => null);
  if (!canonicalFile || !canonicalFile.startsWith(canonicalRoot + path.sep)) return null;
  const raw = await fs.readFile(canonicalFile, 'utf8').catch(() => null);
  if (raw === null) return null;
  const lines = raw.split('\n');
  return {
    path: relPath,
    content: lines.slice(0, maxLines).join('\n'),
    totalLines: lines.length,
  };
}
