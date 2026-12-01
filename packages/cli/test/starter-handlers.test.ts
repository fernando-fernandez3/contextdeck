import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { renderStarterVideo, renderStarterSlide, validateNarrationWav } from '../src/starter-handlers.js';
function wav() {
 const data = Buffer.alloc(44 + 16000); data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(16000, 40);
 for (let i = 0; i < 8000; i++) data.writeInt16LE(Math.round(Math.sin(i * 0.2) * 5000), 44 + 2 * i);
 return data;
}
it.each(['say', 'ffmpeg'])('collects a nested %s process when the media handler is killed', async command => {
 if (process.platform === 'win32') return;
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'starter-lifetime-'));
 let child: ReturnType<typeof spawn> | undefined; let pid: number | undefined;
 const alive = (id: number) => { try { return !/^[ZX]/.test(execFileSync('/bin/ps', ['-p', String(id), '-o', 'stat='], { encoding: 'utf8' }).trim()); } catch { return false; } };
 try {
  const bin = path.join(root, 'bin'); await fs.mkdir(bin);
  const pidFile = path.join(root, 'media.pid'); const source = path.join(root, 'speech.wav'); await fs.writeFile(source, wav());
  const stall = `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);`;
  await fs.writeFile(path.join(bin, 'say'), command === 'say' ? stall : `#!${process.execPath}\nrequire('node:fs').copyFileSync(${JSON.stringify(source)},process.argv[process.argv.indexOf('-o')+1]);`, { mode: 0o700 });
  await fs.writeFile(path.join(bin, 'ffmpeg'), command === 'ffmpeg' ? stall : `#!${process.execPath}\nprocess.exit(1);`, { mode: 0o700 });
  await fs.writeFile(path.join(bin, 'ffprobe'), `#!${process.execPath}\nprocess.exit(1);`, { mode: 0o700 });
  const font = process.platform === 'darwin' ? '/System/Library/Fonts/Supplemental/Arial.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const runner = path.join(root, 'runner.mjs');
  await fs.writeFile(runner, `import {renderStarterVideo} from ${JSON.stringify(pathToFileURL(path.resolve('dist/starter-handlers.js')).href)}; await renderStarterVideo(${JSON.stringify({ text: 'Synthetic process lifetime test.', outputDir: path.join(root, 'out'), cacheDir: path.join(root, 'cache'), platform: 'darwin', env: { PATH: bin, HOME: root, CONTEXTDECK_VIDEO_FONT: font } })});`);
  child = spawn(process.execPath, [runner], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; child.stderr!.on('data', d => { errors += d; });
  for (let i = 0; i < 100 && !pid; i++) { pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => '')) || undefined; if (!pid) await new Promise(r => setTimeout(r, 25)); }
  expect(pid, errors).toBeGreaterThan(1); expect(alive(pid!)).toBe(true);
  const exited = new Promise(resolve => child!.once('exit', resolve)); child.kill('SIGKILL'); await exited;
  for (let i = 0; i < 100 && alive(pid!); i++) await new Promise(r => setTimeout(r, 25));
  expect(alive(pid!)).toBe(false);
 } finally {
  if (child && child.exitCode === null && child.signalCode === null) { const closed = new Promise(resolve => child!.once('exit', resolve)); child.kill('SIGKILL'); await closed; }
  if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  await fs.rm(root, { recursive: true, force: true });
 }
});
it('validates narration, bounds segments and reuses content cache with fixture rendering', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'starter-fixture-')); const inputs: string[] = [];
 const server = http.createServer(async (request, response) => { let raw = ''; for await (const chunk of request) raw += chunk; const input = JSON.parse(raw).input; inputs.push(input); response.writeHead(200, { 'Content-Type': 'audio/wav' }); response.end(wav()); });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 try {
  expect(validateNarrationWav(wav()).durationSec).toBe(1); const silent = wav(); silent.fill(0, 44); expect(() => validateNarrationWav(silent)).toThrow('silent');
  const bin = path.join(root, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'ffmpeg'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), Buffer.alloc(2000, 1));`, { mode: 0o700 });
  await fs.writeFile(path.join(bin, 'ffprobe'), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ format: { duration: 3 }, streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] }));`, { mode: 0o700 });
  const env = { PATH: bin, HOME: root, CONTEXTDECK_NARRATION_URL: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/v1/audio/speech` };
  const input = { text: 'A synthetic decision for a fixture. '.repeat(30), outputDir: path.join(root, 'output'), cacheDir: path.join(root, 'cache'), env };
  const result = await renderStarterVideo(input); expect(result.segments).toBeGreaterThan(1); expect(inputs.every(i => i.length <= 500)).toBe(true);
  const count = inputs.length; await renderStarterVideo(input); expect(inputs).toHaveLength(count);
  await expect(renderStarterVideo({ ...input, env: { ...env, CONTEXTDECK_NARRATION_URL: 'https://api.example.com/speech' } })).rejects.toThrow('loopback');
 } finally { await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(root, { recursive: true, force: true }); }
});
it('uses native Mac narration as bounded data and renders PNG slides without drawtext', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'starter-macos-'));
 try {
  const bin = path.join(root, 'bin'); await fs.mkdir(bin);
  const source = path.join(root, 'speech.wav'); await fs.writeFile(source, wav());
  const observed = path.join(root, 'observed.json');
  await fs.writeFile(path.join(bin, 'say'), `#!${process.execPath}\nlet input=''; process.stdin.on('data',d=>input+=d); process.stdin.on('end',()=>{ const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({input,args:process.argv.slice(2)})); fs.copyFileSync(${JSON.stringify(source)},process.argv[process.argv.indexOf('-o')+1]); });`, { mode: 0o700 });
  await fs.writeFile(path.join(bin, 'ffmpeg'), `#!${process.execPath}\nif(process.argv.some(a=>a.includes('drawtext'))) process.exit(1); require('node:fs').writeFileSync(process.argv.at(-1),Buffer.alloc(2000,1));`, { mode: 0o700 });
  await fs.writeFile(path.join(bin, 'ffprobe'), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({format:{duration:1},streams:[{codec_type:'video'},{codec_type:'audio'}]}));`, { mode: 0o700 });
  const font = process.platform === 'darwin' ? '/System/Library/Fonts/Supplemental/Arial.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const env = { PATH: bin, HOME: root, CONTEXTDECK_VIDEO_FONT: font };
  const text = 'Use SQLite & keep <script> as literal text. [[rate 400]]';
  const input = { text, outputDir: path.join(root, 'out'), cacheDir: path.join(root, 'cache'), platform: 'darwin' as const, env };
  await renderStarterVideo(input);
  const captured = JSON.parse(await fs.readFile(observed, 'utf8'));
  expect(captured.input).toBe(text.replace('[[', '[ [')); expect(captured.args).not.toContain(text);
  expect(captured.args).toContain('--data-format=LEI16@22050');
  const slide = await fs.readFile(path.join(input.outputDir, 'slide-0.png'));
  expect(slide.subarray(1, 4).toString()).toBe('PNG');
  expect(slide.readUInt32BE(16)).toBe(1280); expect(slide.readUInt32BE(20)).toBe(720);
  expect(slide.equals(await renderStarterSlide('Different current decision', font))).toBe(false);
  await fs.rm(observed); await renderStarterVideo(input);
  await expect(fs.stat(observed)).rejects.toThrow();
  await expect(renderStarterSlide('Needs font', path.join(root, 'missing.ttf'))).rejects.toThrow('Needs setup');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('fits maximum-length wide text inside slide margins without truncation', async () => {
 const font = process.platform === 'darwin' ? '/System/Library/Fonts/Supplemental/Arial.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
 const png = await renderStarterSlide('W'.repeat(500), font);
 const { Resvg } = await import('@resvg/resvg-js');
 const image = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><image href="data:image/png;base64,${png.toString('base64')}" width="1280" height="720"/></svg>`).render();
 const pixels = image.pixels; let white = 0;
 for (let y = 0; y < 720; y++) for (let x = 0; x < 1280; x++) {
  const i = (y * 1280 + x) * 4;
  if (pixels[i] > 200 && pixels[i + 1] > 200 && pixels[i + 2] > 200) {
   white++; expect(x).toBeGreaterThanOrEqual(69); expect(x).toBeLessThanOrEqual(1210);
   expect(y).toBeGreaterThanOrEqual(79); expect(y).toBeLessThanOrEqual(630);
  }
 }
 expect(white).toBeGreaterThan(1000);
 await expect(renderStarterSlide('W'.repeat(501), font)).rejects.toThrow('500');
});
it('blocks a claimed job when its trusted handler reports a missing local dependency', async () => {
 const { ContextDeckStore, trustWorkerConfig } = await import('@contextdeck/core');
 const { runWorkerOnce } = await import('../src/worker.js');
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'missing-dependency-'));
 try {
  const home = path.join(root, 'home'); await fs.mkdir(home); const contextHome = path.join(home, '.contextdeck'); await fs.mkdir(contextHome);
  const env = { ...process.env, HOME: home, CONTEXTDECK_HOME: contextHome };
  const store = new ContextDeckStore({ deckDir: path.join(root, 'deck'), env }); await store.createBoard({ title: 'Main', slug: 'main' });
  const media = await store.addMedia('main', { title: 'Video', kind: 'video' }); const job = (await store.createRefreshJob('main', { artifactType: 'media', artifactId: media.id })).job;
  const fake = path.join(root, 'fixture.cjs'); await fs.writeFile(fake, "process.stderr.write('Needs setup: install a fixture narration service.'); process.exit(1);");
  await fs.writeFile(path.join(contextHome, 'worker.yaml'), JSON.stringify({ handlers: { video: { argv: [process.execPath, fake] } } })); await trustWorkerConfig({ env });
  expect((await runWorkerOnce(store, { env })).status).toBe('blocked');
  expect((await store.getJob('main', job.id))?.status).toBe('blocked');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('supplies canonical job paths when the operating system temp directory is an alias', async () => {
 const { ContextDeckStore, trustWorkerConfig } = await import('@contextdeck/core');
 const { runWorkerOnce } = await import('../src/worker.js');
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-temp-alias-')); const previous = process.env.TMPDIR;
 try {
  const real = path.join(await fs.realpath(root), 'real'); await fs.mkdir(real);
  const alias = path.join(root, 'alias'); await fs.symlink(real, alias, 'dir');
  process.env.TMPDIR = alias;
  const home = path.join(root, 'home'); const contextHome = path.join(home, '.contextdeck'); await fs.mkdir(contextHome, { recursive: true });
  const env = { ...process.env, HOME: home, CONTEXTDECK_HOME: contextHome };
  const store = new ContextDeckStore({ deckDir: path.join(root, 'deck'), env }); await store.createBoard({ title: 'Main', slug: 'main' });
  const media = await store.addMedia('main', { title: 'Video', kind: 'video' }); await store.createRefreshJob('main', { artifactType: 'media', artifactId: media.id });
  const observed = path.join(root, 'observed'); const handler = path.join(root, 'handler.cjs');
  await fs.writeFile(handler, `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({actual:process.env.CONTEXTDECK_JOB_FILE,canonical:fs.realpathSync(process.env.CONTEXTDECK_JOB_FILE)}));`);
  await fs.writeFile(path.join(contextHome, 'worker.yaml'), JSON.stringify({ handlers: { video: { argv: [process.execPath, handler] } } })); await trustWorkerConfig({ env });
  await runWorkerOnce(store, { env });
  const result = JSON.parse(await fs.readFile(observed, 'utf8'));
  expect(result.actual).toBe(result.canonical); expect(result.actual.startsWith(real + path.sep)).toBe(true);
 } finally { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; await fs.rm(root, { recursive: true, force: true }); }
});
