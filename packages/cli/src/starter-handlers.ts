import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ContextDeckStore, atomicWriteFile, assertCanonicalOwnedDirectory, executeSupervisedCommand, resolveAbsoluteExecutable, SecurityError, type Decision, type QuizQuestion } from '@contextdeck/core';

// Media groups also follow this handler's lifetime, including outer-worker SIGKILL.
const executeMediaCommand: typeof executeSupervisedCommand = params => executeSupervisedCommand({ ...params, parentDeathGuard: process.platform !== 'win32' });

export function starterQuizQuestions(decisions: Decision[]): QuizQuestion[] {
  const accepted = decisions.filter(d => d.status === 'accepted').slice(0, 12);
  if (!accepted.length) throw new Error('Add an accepted decision before creating a quiz.');
  return accepted.map((d, i) => ({ id: `q_${i + 1}`, prompt: `Which choice is currently accepted for decision ${d.id}?`, type: 'multiple_choice', options: [d.title, 'This decision is still proposed', 'This decision was rejected'], correctIndex: 0, explanation: d.summary || d.rationale.slice(0, 1000) || `The accepted decision is: ${d.title}.`, relatedDecisionIds: [d.id] }));
}

export function validateNarrationWav(data: Buffer): { durationSec: number; peak: number } {
  if (data.length < 44 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Narration did not return a WAV file.');
  let format = 0, channels = 0, rate = 0, bits = 0; let pcm: Buffer | undefined;
  for (let offset = 12; offset + 8 <= data.length;) {
    const name = data.toString('ascii', offset, offset + 4); const size = data.readUInt32LE(offset + 4); const start = offset + 8;
    if (start + size > data.length) throw new Error('Truncated narration WAV.');
    if (name === 'fmt ' && size >= 16) { format = data.readUInt16LE(start); channels = data.readUInt16LE(start + 2); rate = data.readUInt32LE(start + 4); bits = data.readUInt16LE(start + 14); }
    if (name === 'data') pcm = data.subarray(start, start + size);
    offset = start + size + (size % 2);
  }
  if (!pcm || ![1, 2].includes(channels) || rate < 8000 || rate > 192000 || !((format === 1 && bits === 16) || (format === 3 && bits === 32))) throw new Error('Narration must contain 16-bit PCM or 32-bit float audio.');
  const width = bits / 8; const durationSec = pcm.length / (rate * channels * width);
  let peak = 0;
  for (let i = 0; i + width <= pcm.length; i += width) peak = Math.max(peak, Math.abs(format === 1 ? pcm.readInt16LE(i) / 32768 : pcm.readFloatLE(i)));
  if (!Number.isFinite(peak) || peak < 0.001 || durationSec < 0.15 || durationSec > 180) throw new Error('Narration is silent or has an invalid duration.');
  return { durationSec, peak };
}

const escapeXml = (text: string) => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

/** Text is escaped into a fixed SVG, with no links, external images or scripts.
 * Rasterizing before ffmpeg also works with builds that omit drawtext. */
export async function renderStarterSlide(text: string, font: string): Promise<Buffer> {
  if (!text.trim() || text.length > 500) throw new Error('Slide text must contain 1 to 500 characters.');
  if (!path.isAbsolute(font) || !(await fs.stat(font).catch(() => null))?.isFile()) throw new Error('Needs setup: set CONTEXTDECK_VIDEO_FONT to an installed font file.');
  const { Resvg } = await import('@resvg/resvg-js').catch(() => { throw new Error('Needs setup: reinstall @contextdeck/cli with optional dependencies enabled for the SVG renderer.'); });
  const clean = text.replace(/[\u0000-\u001f]/g, ' ');
  const lines = clean.match(/.{1,55}(?:\s|$)|.{1,55}/g) ?? [clean];
  const opening = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">';
  const content = `<g fill="white" font-size="28">${lines.map((line, i) => `<text x="0" y="${28 + 34 * i}">${escapeXml(line.trim())}</text>`).join('')}</g>`;
  const options = { font: { loadSystemFonts: false, fontFiles: [font] } };
  const bounds = new Resvg(opening + content + '</svg>', options).getBBox();
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) throw new Error('Needs setup: the selected font could not render slide text.');
  const scale = Math.min(1, 1140 / bounds.width, 550 / bounds.height);
  const svg = `${opening}<rect width="1280" height="720" fill="#111827"/><g transform="translate(70 80) scale(${scale}) translate(${-bounds.x} ${-bounds.y})">${content}</g></svg>`;
  return new Resvg(svg, options).render().asPng();
}

export async function renderStarterVideo(input: { text: string; outputDir: string; cacheDir: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): Promise<{ file: string; durationSec: number; segments: number }> {
  const env = input.env ?? process.env;
  const ffmpeg = resolveAbsoluteExecutable('ffmpeg', { env });
  const ffprobe = resolveAbsoluteExecutable('ffprobe', { env });
  if (!ffmpeg || !ffprobe) throw new Error('Needs setup: install ffmpeg and ffprobe to render local video.');
  const platform = input.platform ?? process.platform;
  const engine = env.CONTEXTDECK_NARRATION_ENGINE ?? (platform === 'darwin' && !env.CONTEXTDECK_NARRATION_URL ? 'macos-say' : 'http');
  if (!['http', 'macos-say'].includes(engine)) throw new Error('Needs setup: CONTEXTDECK_NARRATION_ENGINE must be http or macos-say.');
  const say = engine === 'macos-say' ? resolveAbsoluteExecutable('say', { env }) : null;
  if (engine === 'macos-say' && !say) throw new Error('Needs setup: macos-say narration requires the macOS say executable.');
  const endpoint = new URL(env.CONTEXTDECK_NARRATION_URL ?? 'http://127.0.0.1:8880/v1/audio/speech');
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) || endpoint.username || endpoint.password) throw new SecurityError('Starter narration must use a local loopback HTTP endpoint.');
  const voice = env.CONTEXTDECK_NARRATION_VOICE ?? (engine === 'macos-say' ? 'Samantha' : 'af_heart');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_ -]{0,79}$/.test(voice)) throw new SecurityError('Invalid narration voice.');
  await fs.mkdir(input.outputDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(input.cacheDir, { recursive: true, mode: 0o700 });
  for (const dir of [input.outputDir, input.cacheDir]) { assertCanonicalOwnedDirectory(dir); if ((await fs.stat(dir)).mode & 0o077) throw new SecurityError('Render output and cache directories must be private.'); }
  const text = input.text.replace(/\s+/g, ' ').trim().slice(0, 3000);
  if (!text) throw new Error('No narration content.');
  const words = text.split(' '); const segments: string[] = []; let current = '';
  for (const word of words) {
    for (let offset = 0; offset < word.length; offset += 400) {
      const part = word.slice(offset, offset + 400);
      if (current.length + part.length + 1 > 500) { segments.push(current); current = ''; }
      current += (current ? ' ' : '') + part;
    }
  }
  if (current) segments.push(current);
  let durationSec = 0;
  const files: string[] = [];
  for (const [i, segment] of segments.entries()) {
    const key = crypto.createHash('sha256').update(JSON.stringify(['starter-video-v2', segment, engine, voice, engine === 'http' ? endpoint.href : 'pcm-22050', 1.0])).digest('hex');
    const cache = path.join(input.cacheDir, `${key}.wav`);
    let wav: Buffer | null = null;
    const cached = await fs.lstat(cache).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (cached) {
      if (!cached.isFile() || cached.isSymbolicLink() || cached.nlink !== 1 || cached.size > 24 * 1024 * 1024 || (cached.mode & 0o077)) throw new SecurityError('Unsafe narration cache file.');
      const handle = await fs.open(cache, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { const st = await handle.stat(); if (st.ino !== cached.ino || st.size > 24 * 1024 * 1024) throw new SecurityError('Narration cache changed.'); wav = await handle.readFile(); } finally { await handle.close(); }
    }
    if (!wav) {
      if (engine === 'macos-say') {
        const spoken = path.join(input.outputDir, `speech-${i}.wav`);
        const result = await executeMediaCommand({ argv: [say!, '-v', voice, '-o', spoken, '--file-format=WAVE', '--data-format=LEI16@22050'], stdin: segment.replace(/\[\[/g, '[ ['), cwd: input.outputDir, env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME }, timeoutMs: 60000, maxCaptureBytes: 4000 });
        if (!result.ok) throw new Error(`Needs setup: macOS narration failed. Select an installed voice with CONTEXTDECK_NARRATION_VOICE. ${result.stderr.slice(-500)}`);
        const st = await fs.lstat(spoken);
        if (!st.isFile() || st.isSymbolicLink() || st.size > 24 * 1024 * 1024) throw new Error('Invalid macOS narration output.');
        wav = await fs.readFile(spoken);
        await fs.rm(spoken);
      } else {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: segment, voice, speed: 1.0 }), signal: AbortSignal.timeout(60000), redirect: 'error' }).catch((error: Error) => { if (error.name === 'TimeoutError' || error.name === 'AbortError') throw error; throw new Error('Needs setup: start a compatible local narration service at the configured loopback endpoint.'); });
      if (!response.ok) throw new Error(`Needs setup: local narration returned HTTP ${response.status}.`);
      const reader = response.body!.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      while (true) { const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.length; if (bytes > 24 * 1024 * 1024) { await reader.cancel(); throw new Error('Narration exceeds size limit.'); } chunks.push(chunk.value); }
      wav = Buffer.concat(chunks);
      }
      validateNarrationWav(wav);
      await atomicWriteFile(cache, wav, 0o600);
    }
    durationSec += validateNarrationWav(wav).durationSec;
    const audioPath = path.join(input.outputDir, `audio-${i}.wav`); await fs.writeFile(audioPath, wav, { mode: 0o600 });
    const slidePath = path.join(input.outputDir, `slide-${i}.png`);
    const font = env.CONTEXTDECK_VIDEO_FONT ?? (platform === 'darwin' ? '/System/Library/Fonts/Supplemental/Arial.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
    await fs.writeFile(slidePath, await renderStarterSlide(segment, font), { mode: 0o600 });
    const videoPath = path.join(input.outputDir, `segment-${i}.mp4`);
    const result = await executeMediaCommand({ argv: [ffmpeg, '-nostdin', '-y', '-loop', '1', '-framerate', '24', '-i', slidePath, '-i', audioPath, '-c:v', 'libx264', '-threads', '1', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', videoPath], cwd: input.outputDir, env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME }, timeoutMs: 180000, maxCaptureBytes: 8000 });
    if (!result.ok) throw new Error(`Local render failed: ${result.stderr.slice(-1500)}`);
    files.push(`file 'segment-${i}.mp4'`);
  }
  const concat = path.join(input.outputDir, 'segments.txt'); await fs.writeFile(concat, files.join('\n') + '\n', { mode: 0o600 });
  const file = path.join(input.outputDir, 'video.mp4');
  const joined = await executeMediaCommand({ argv: [ffmpeg, '-nostdin', '-y', '-f', 'concat', '-safe', '1', '-i', concat, '-c', 'copy', '-movflags', '+faststart', file], cwd: input.outputDir, env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME }, timeoutMs: 60000, maxCaptureBytes: 8000 });
  if (!joined.ok || (await fs.stat(file)).size < 1000) throw new Error('Video assembly failed.');
  const probe = await executeMediaCommand({ argv: [ffprobe, '-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], cwd: input.outputDir, env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME }, timeoutMs: 10000, maxCaptureBytes: 8000 });
  if (!probe.ok) throw new Error('Rendered video validation failed.');
  const media = JSON.parse(probe.stdout);
  const actualDuration = Number(media.format?.duration);
  if (!media.streams?.some((stream: { codec_type: string }) => stream.codec_type === 'video') || !media.streams?.some((stream: { codec_type: string }) => stream.codec_type === 'audio') || !Number.isFinite(actualDuration) || Math.abs(actualDuration - durationSec) > Math.max(1, durationSec * 0.2)) throw new Error('Rendered video has invalid streams or duration.');
  return { file, durationSec: actualDuration, segments: segments.length };
}

export async function runStarterHandler(kind: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const jobFile = env.CONTEXTDECK_JOB_FILE; const deckDir = env.CONTEXTDECK_DECK_DIR;
  if (!jobFile || !deckDir || !path.isAbsolute(jobFile) || !path.isAbsolute(deckDir)) throw new SecurityError('Starter handlers require an active worker job.');
  const st = await fs.lstat(jobFile);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 2 * 1024 * 1024 || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new SecurityError('Unsafe worker payload.');
  const payload = JSON.parse(await fs.readFile(jobFile, 'utf8'));
  if (payload.deckDir !== deckDir || payload.job.id !== env.CONTEXTDECK_JOB_ID || payload.job.leaseToken !== env.CONTEXTDECK_LEASE_TOKEN || payload.board !== env.CONTEXTDECK_BOARD) throw new SecurityError('Worker payload identity mismatch.');
  const store = new ContextDeckStore({ deckDir }); const job = payload.job; const leaseToken = env.CONTEXTDECK_LEASE_TOKEN!;
  await store.renewJob(payload.board, job.id, { leaseToken });
  const context = await store.getWorkerJobContext(payload.board, job);
  const accepted = context.decisions.filter(d => d.status === 'accepted');
  const basedOnDecisions = accepted.slice(0, 100).map(d => d.id);
  if (kind === 'quiz' && job.artifactType === 'quiz') {
    await store.updateQuiz(payload.board, job.artifactId, { questions: starterQuizQuestions(accepted), basedOnDecisions, jobId: job.id, leaseToken });
  } else if (kind === 'video' && job.artifactType === 'media') {
    const transcript = [`${context.artifact?.title ?? context.config.title}.`, ...accepted.slice(0, 12).map(d => `${d.title}. ${d.summary}`)].join(' ').slice(0, 3000);
    const outputDir = path.join(path.dirname(jobFile), 'render');
    const result = await renderStarterVideo({ text: transcript, outputDir, cacheDir: path.join(deckDir, '.runtime/starter-cache'), env });
    await store.updateMedia(payload.board, job.artifactId, { sourceFilePath: result.file, fileName: 'video.mp4', mimeType: 'video/mp4', transcript, durationSec: result.durationSec, basedOnDecisions, jobId: job.id, leaseToken });
  } else throw new Error('Starter handler does not match this artifact.');
  console.log('Published validated starter artifact.');
}
