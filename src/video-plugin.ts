import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BoardDossier, ExplainerVideo, VideoChapter } from './schema.js';
import { V2Store, atomicWriteFile } from './store.js';

const execFileAsync = promisify(execFile);

export interface VideoPluginCapabilities {
  available: boolean;
  kokoroPython: string;
  narrateScript: string;
  renderScript: string;
  reason?: string;
}

export function detectVideoPlugin(): VideoPluginCapabilities {
  const home = os.homedir();
  const kokoroPython = process.env.CONTEXTDECK_KOKORO_PYTHON ?? path.join(home, '.local/share/kokoro/venv/bin/python');
  const skillDir = process.env.CONTEXTDECK_VIDEO_SKILL_DIR ?? path.join(home, '.gemini/config/skills/idea-to-video/scripts');
  const narrateScript = path.join(skillDir, 'narrate.py');
  const renderScript = path.join(skillDir, 'render.py');
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

  const missing: string[] = [];
  if (!fsSync.existsSync(kokoroPython)) missing.push('Kokoro Python venv');
  if (!fsSync.existsSync(narrateScript)) missing.push('narrate.py');
  if (!fsSync.existsSync(renderScript)) missing.push('render.py');
  if (process.platform === 'darwin' && !fsSync.existsSync(chrome)) missing.push('Google Chrome');

  return {
    available: missing.length === 0,
    kokoroPython,
    narrateScript,
    renderScript,
    ...(missing.length ? { reason: `Optional local plugin unavailable (missing: ${missing.join(', ')}).` } : {}),
  };
}

interface SceneSpec {
  id: string;
  label: string;
  narration: string;
  pause_after: number;
}

function cleanSpeech(text: string): string {
  return text
    .replace(/[`*_#]/g, '')
    .replace(/\bCLI\b/g, 'C L I')
    .replace(/\bMCP\b/g, 'M C P')
    .replace(/\bSSE\b/g, 'S S E')
    .replace(/\bSVG\b/g, 'S V G')
    .replace(/\bLOC\b/g, 'lines of code')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildScenesFromDossier(dossier: BoardDossier): { scenes: SceneSpec[]; deckData: Record<string, unknown> } {
  const flow = dossier.architecture.flows[0];
  const topDecisions = dossier.state.decisions.filter((d) => d.status === 'accepted').slice(0, 3);
  const topNodes = dossier.architecture.nodes.slice(0, 6);
  const topNow = dossier.state.now.slice(0, 3);
  const topNext = dossier.state.next.slice(0, 3);
  const model = dossier.learning.mentalModels[0];

  const scenes: SceneSpec[] = [
    {
      id: '01-hook',
      label: 'North Star',
      narration: cleanSpeech(`${dossier.title}. ${dossier.state.northStar}`),
      pause_after: 0.45,
    },
    {
      id: '02-state',
      label: 'Current State',
      narration: cleanSpeech(dossier.state.executiveSummary),
      pause_after: 0.45,
    },
    {
      id: '03-architecture',
      label: 'System Architecture',
      narration: cleanSpeech(
        `${dossier.architecture.overview} It splits cleanly across ${dossier.architecture.layers.map((l) => l.label).join(', ')}.`,
      ),
      pause_after: 0.45,
    },
    {
      id: '04-flow',
      label: flow ? flow.title : 'Data Flow',
      narration: cleanSpeech(
        flow
          ? `Here is how ${flow.title} runs end to end. ${flow.steps.slice(0, 3).map((s) => `${s.title}: ${s.caption}`).join(' ')}`
          : `Data moves deterministically across ${topNodes.slice(0, 3).map((n) => n.label).join(', then ')}.`,
      ),
      pause_after: 0.45,
    },
    {
      id: '05-decisions',
      label: 'Key Tradeoffs',
      narration: cleanSpeech(
        topDecisions.length
          ? `Key architectural calls locking this design in: ${topDecisions.slice(0, 2).map((d) => `${d.title}. ${d.choice}`).join(' ')}`
          : model
            ? `The key mental model to keep in mind: ${model.title}. ${model.tagline}.`
            : 'Every subsystem is isolated behind clean typed boundaries.',
      ),
      pause_after: 0.45,
    },
    {
      id: '06-direction',
      label: 'Now & Next',
      narration: cleanSpeech(
        `Right now on branch ${dossier.branch}: ${topNow[0]?.title ?? 'stabilizing core'}. Next up: ${topNext[0]?.title ?? 'shipping the next milestone'}.`,
      ),
      pause_after: 0.9,
    },
  ];

  return {
    scenes,
    deckData: {
      title: dossier.title,
      tagline: dossier.tagline,
      branch: dossier.branch,
      headSha: dossier.headSha.slice(0, 7),
      revision: dossier.revision,
      health: dossier.state.health,
      fileCount: dossier.metrics.fileCount,
      totalLoc: dossier.metrics.totalLoc,
      northStar: dossier.state.northStar,
      executiveSummary: dossier.state.executiveSummary,
      momentumNote: dossier.state.momentumNote,
      layers: dossier.architecture.layers,
      nodes: topNodes,
      flow: flow ?? null,
      decisions: topDecisions,
      now: topNow,
      next: topNext,
      mentalModel: model ?? null,
    },
  };
}

function escapeHtmlJson(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function buildMotionGraphicsHtml(deckData: Record<string, unknown>, timeline: { total_duration: number; scenes: Array<{ id: string; label: string; start: number; end: number; duration: number }> }): string {
  // Editorial high-contrast motion graphics: solid warm-paper / deep-slate surfaces, zero gradients,
  // crisp typographic hierarchy, pure deterministic window.seek(t) rendering.
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>ContextDeck Architecture Explainer</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    background: #0F1216;
    color: #F4F4F1;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    position: relative;
    width: 1920px;
    height: 1080px;
    background: #0F1216;
    padding: 72px 96px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid #262C36;
    padding-bottom: 22px;
    z-index: 10;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 16px;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: #F4F4F1;
  }
  .brand-mark {
    width: 14px;
    height: 14px;
    border-radius: 4px;
    background: #6ED8C7;
  }
  .meta-pills {
    display: flex;
    gap: 14px;
    font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
    font-size: 18px;
  }
  .pill {
    padding: 8px 16px;
    border-radius: 8px;
    background: #171C24;
    border: 1px solid #2A313D;
    color: #B4BECB;
  }
  .pill-accent {
    background: #112A28;
    border-color: #215953;
    color: #6ED8C7;
  }
  .scene-layer {
    position: relative;
    flex: 1;
    display: flex;
    align-items: center;
    padding: 40px 0;
  }
  .scene {
    position: absolute;
    inset: 40px 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    opacity: 0;
    pointer-events: none;
  }
  .eyebrow {
    font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
    font-size: 18px;
    text-transform: uppercase;
    letter-spacing: 0.14em;
    color: #6ED8C7;
    margin-bottom: 20px;
  }
  .hero-title {
    font-size: 86px;
    font-weight: 700;
    letter-spacing: -0.035em;
    line-height: 1.04;
    max-width: 1500px;
    margin-bottom: 28px;
  }
  .hero-sub {
    font-size: 36px;
    line-height: 1.38;
    color: #B4BECB;
    max-width: 1420px;
    font-weight: 400;
  }
  .stat-row {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 28px;
    margin-top: 52px;
  }
  .card {
    background: #161B22;
    border: 1px solid #2A313D;
    border-radius: 16px;
    padding: 32px 36px;
  }
  .card-label {
    font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
    font-size: 16px;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: #8490A0;
    margin-bottom: 12px;
  }
  .card-big {
    font-size: 46px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #F4F4F1;
  }
  .card-desc {
    font-size: 24px;
    line-height: 1.45;
    color: #B4BECB;
    margin-top: 10px;
  }
  .arch-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 24px;
    margin-top: 28px;
  }
  .node-card {
    background: #161B22;
    border: 1px solid #2A313D;
    border-radius: 14px;
    padding: 26px 28px;
  }
  .node-kind {
    display: inline-block;
    font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
    font-size: 14px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #6ED8C7;
    background: #112A28;
    border: 1px solid #1E4D48;
    padding: 4px 10px;
    border-radius: 6px;
    margin-bottom: 14px;
  }
  .node-title {
    font-size: 28px;
    font-weight: 650;
    color: #F4F4F1;
    margin-bottom: 10px;
  }
  .node-summary {
    font-size: 20px;
    line-height: 1.42;
    color: #B4BECB;
  }
  .flow-steps {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 28px;
    margin-top: 32px;
  }
  .step-card {
    background: #161B22;
    border: 1px solid #2A313D;
    border-radius: 16px;
    padding: 32px;
  }
  .step-card.active {
    border-color: #6ED8C7;
    background: #142224;
  }
  .step-num {
    font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
    font-size: 20px;
    font-weight: 700;
    color: #6ED8C7;
    margin-bottom: 16px;
  }
  .decision-list {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 28px;
    margin-top: 30px;
  }
  .two-col {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 32px;
    margin-top: 30px;
  }
  .list-item {
    padding: 18px 0;
    border-bottom: 1px solid #242B35;
  }
  .list-item:last-child { border-bottom: none; }
  .list-title {
    font-size: 26px;
    font-weight: 650;
    color: #F4F4F1;
    margin-bottom: 6px;
  }
  .list-body {
    font-size: 20px;
    line-height: 1.4;
    color: #A6B2C1;
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-top: 1px solid #262C36;
    padding-top: 22px;
    z-index: 10;
  }
  .chapters {
    display: flex;
    gap: 14px;
  }
  .chap {
    font-family: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
    font-size: 16px;
    color: #6F7B8B;
    padding: 6px 14px;
    border-radius: 8px;
    border: 1px solid transparent;
  }
  .chap.active {
    color: #F4F4F1;
    background: #171C24;
    border-color: #6ED8C7;
  }
  .progress-track {
    width: 340px;
    height: 6px;
    background: #1E242D;
    border-radius: 99px;
    overflow: hidden;
  }
  .progress-fill {
    height: 100%;
    width: 0%;
    background: #6ED8C7;
  }
</style>
</head>
<body>
<div class="stage">
  <div class="topbar">
    <div class="brand">
      <div class="brand-mark"></div>
      <span id="brand-title"></span>
    </div>
    <div class="meta-pills">
      <span class="pill" id="meta-branch"></span>
      <span class="pill" id="meta-scale"></span>
      <span class="pill pill-accent" id="meta-health"></span>
    </div>
  </div>

  <div class="scene-layer">
    <!-- Scene 0: Hook / North Star -->
    <div class="scene" id="scene-0">
      <div class="eyebrow">01 / NORTH STAR</div>
      <div class="hero-title" id="s0-title"></div>
      <div class="hero-sub" id="s0-northstar"></div>
      <div class="stat-row">
        <div class="card">
          <div class="card-label">Codebase Scale</div>
          <div class="card-big" id="s0-files"></div>
          <div class="card-desc" id="s0-loc"></div>
        </div>
        <div class="card">
          <div class="card-label">Active Branch</div>
          <div class="card-big" id="s0-branch"></div>
          <div class="card-desc" id="s0-sha"></div>
        </div>
        <div class="card">
          <div class="card-label">Dossier Revision</div>
          <div class="card-big" id="s0-rev"></div>
          <div class="card-desc">Auto-synthesized from live git & sessions</div>
        </div>
      </div>
    </div>

    <!-- Scene 1: Current State -->
    <div class="scene" id="scene-1">
      <div class="eyebrow">02 / CURRENT STATE</div>
      <div class="hero-title" style="font-size:62px;">Where the project stands today</div>
      <div class="card" style="padding:44px 48px; margin-top:12px;">
        <div class="hero-sub" style="color:#F4F4F1; font-size:34px;" id="s1-summary"></div>
        <div class="card-desc" style="margin-top:28px; color:#6ED8C7; font-family:monospace; font-size:22px;" id="s1-momentum"></div>
      </div>
    </div>

    <!-- Scene 2: Architecture -->
    <div class="scene" id="scene-2">
      <div class="eyebrow">03 / SYSTEM ARCHITECTURE</div>
      <div class="hero-title" style="font-size:56px; margin-bottom:12px;">How the subsystems fit together</div>
      <div class="arch-grid" id="s2-nodes"></div>
    </div>

    <!-- Scene 3: Data Flow -->
    <div class="scene" id="scene-3">
      <div class="eyebrow">04 / EXECUTION FLOW</div>
      <div class="hero-title" style="font-size:56px; margin-bottom:12px;" id="s3-title"></div>
      <div class="flow-steps" id="s3-steps"></div>
    </div>

    <!-- Scene 4: Key Decisions -->
    <div class="scene" id="scene-4">
      <div class="eyebrow">05 / KEY ARCHITECTURAL TRADEOFFS</div>
      <div class="hero-title" style="font-size:56px; margin-bottom:12px;">Why it is built this way</div>
      <div class="decision-list" id="s4-decisions"></div>
    </div>

    <!-- Scene 5: Direction -->
    <div class="scene" id="scene-5">
      <div class="eyebrow">06 / DIRECTION</div>
      <div class="hero-title" style="font-size:56px; margin-bottom:12px;">What is live now and what comes next</div>
      <div class="two-col">
        <div class="card">
          <div class="card-label" style="color:#6ED8C7;">IN FLIGHT NOW</div>
          <div id="s5-now"></div>
        </div>
        <div class="card">
          <div class="card-label" style="color:#F2B84B;">NEXT MILESTONES</div>
          <div id="s5-next"></div>
        </div>
      </div>
    </div>
  </div>

  <div class="footer">
    <div class="chapters" id="chapter-bar"></div>
    <div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
  </div>
</div>

<script>
const DECK = ${escapeHtmlJson(deckData)};
const TIMELINE = ${escapeHtmlJson(timeline)};

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
}

// Populate static DOM
document.getElementById('brand-title').textContent = DECK.title;
document.getElementById('meta-branch').textContent = DECK.branch + ' @ ' + DECK.headSha;
document.getElementById('meta-scale').textContent = DECK.fileCount + ' files';
document.getElementById('meta-health').textContent = String(DECK.health).toUpperCase();

document.getElementById('s0-title').textContent = DECK.title;
document.getElementById('s0-northstar').textContent = DECK.northStar;
document.getElementById('s0-files').textContent = DECK.fileCount + ' files';
document.getElementById('s0-loc').textContent = Number(DECK.totalLoc).toLocaleString() + ' lines of code';
document.getElementById('s0-branch').textContent = DECK.branch;
document.getElementById('s0-sha').textContent = 'HEAD ' + DECK.headSha;
document.getElementById('s0-rev').textContent = 'Rev ' + DECK.revision;

document.getElementById('s1-summary').textContent = DECK.executiveSummary;
document.getElementById('s1-momentum').textContent = DECK.momentumNote;

document.getElementById('s2-nodes').innerHTML = (DECK.nodes || []).slice(0, 6).map(n =>
  '<div class="node-card"><div class="node-kind">' + esc(n.kind) + '</div><div class="node-title">' + esc(n.label) + '</div><div class="node-summary">' + esc(n.summary) + '</div></div>'
).join('');

const flowSteps = (DECK.flow && DECK.flow.steps ? DECK.flow.steps : []).slice(0, 3);
document.getElementById('s3-title').textContent = DECK.flow ? DECK.flow.title : 'Primary Execution Flow';
document.getElementById('s3-steps').innerHTML = flowSteps.map((s, idx) =>
  '<div class="step-card" id="flow-step-' + idx + '"><div class="step-num">STEP 0' + (idx + 1) + '</div><div class="node-title">' + esc(s.title) + '</div><div class="node-summary">' + esc(s.caption) + '</div></div>'
).join('');

document.getElementById('s4-decisions').innerHTML = (DECK.decisions || []).slice(0, 2).map(d =>
  '<div class="card"><div class="card-label">ACCEPTED DECISION</div><div class="node-title" style="font-size:30px;">' + esc(d.title) + '</div><div class="card-desc" style="color:#F4F4F1;">' + esc(d.choice) + '</div><div class="card-desc" style="font-size:20px; margin-top:16px;">Tradeoff: ' + esc(d.tradeoff) + '</div></div>'
).join('');

document.getElementById('s5-now').innerHTML = (DECK.now || []).slice(0, 3).map(item =>
  '<div class="list-item"><div class="list-title">' + esc(item.title) + '</div><div class="list-body">' + esc(item.detail) + '</div></div>'
).join('');
document.getElementById('s5-next').innerHTML = (DECK.next || []).slice(0, 3).map(item =>
  '<div class="list-item"><div class="list-title">' + esc(item.title) + '</div><div class="list-body">' + esc(item.detail) + '</div></div>'
).join('');

document.getElementById('chapter-bar').innerHTML = TIMELINE.scenes.map((s, idx) =>
  '<div class="chap" id="chap-' + idx + '">' + esc(s.label) + '</div>'
).join('');

function clamp01(v) { return Math.max(0, Math.min(1, v)); }
function easeOutCubic(v) { return 1 - Math.pow(1 - clamp01(v), 3); }

window.seek = function(t) {
  const total = Math.max(0.1, TIMELINE.total_duration || 1);
  document.getElementById('progress-fill').style.width = (clamp01(t / total) * 100).toFixed(2) + '%';

  let activeIdx = TIMELINE.scenes.length - 1;
  for (let i = 0; i < TIMELINE.scenes.length; i++) {
    const s = TIMELINE.scenes[i];
    if (t >= s.start && t < s.end) { activeIdx = i; break; }
  }

  for (let i = 0; i < TIMELINE.scenes.length; i++) {
    const el = document.getElementById('scene-' + i);
    const chap = document.getElementById('chap-' + i);
    const s = TIMELINE.scenes[i];
    if (!el) continue;
    if (i === activeIdx) {
      const local = Math.max(0, t - s.start);
      const p = easeOutCubic(local / 0.35);
      el.style.opacity = p.toFixed(3);
      el.style.transform = 'translateY(' + ((1 - p) * 18).toFixed(1) + 'px)';
      if (chap) chap.classList.add('active');
    } else {
      el.style.opacity = '0';
      el.style.transform = 'translateY(18px)';
      if (chap) chap.classList.remove('active');
    }
  }

  // Highlight active flow step progressively during scene 3
  if (activeIdx === 3 && flowSteps.length > 0) {
    const s = TIMELINE.scenes[3];
    const frac = clamp01((t - s.start) / Math.max(0.1, s.duration));
    const stepIdx = Math.min(flowSteps.length - 1, Math.floor(frac * flowSteps.length));
    for (let j = 0; j < flowSteps.length; j++) {
      const card = document.getElementById('flow-step-' + j);
      if (card) card.classList.toggle('active', j === stepIdx);
    }
  }
};

window.seek(0);
if (!location.search.includes('render')) {
  const start = performance.now();
  function tick(now) {
    const elapsed = ((now - start) / 1000) % Math.max(1, TIMELINE.total_duration);
    window.seek(elapsed);
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}
</script>
</body>
</html>`;
}

export async function generateBoardExplainerVideo(
  store: V2Store,
  slug: string,
  options: { voice?: string; speed?: number } = {},
): Promise<ExplainerVideo> {
  const caps = detectVideoPlugin();
  const dossier = await store.getDossier(slug);
  if (!dossier) throw new Error(`Board "${slug}" not found.`);

  if (!caps.available) {
    const unavailable: ExplainerVideo = {
      status: 'unavailable',
      chapters: [],
      error: caps.reason,
    };
    await store.saveDossier({
      ...dossier,
      learning: { ...dossier.learning, explainerVideo: unavailable },
    });
    return unavailable;
  }

  const voice = options.voice ?? 'am_michael';
  const mediaDir = store.mediaDir(slug);
  const buildDir = path.join(mediaDir, 'video-build');
  await fs.mkdir(buildDir, { recursive: true, mode: 0o700 });

  await store.saveDossier({
    ...dossier,
    learning: {
      ...dossier.learning,
      explainerVideo: {
        ...(dossier.learning.explainerVideo ?? { chapters: [] }),
        status: 'rendering',
        voice,
      },
    },
  });

  try {
    const { scenes, deckData } = buildScenesFromDossier(dossier);
    const scenesPath = path.join(buildDir, 'scenes.json');
    await atomicWriteFile(
      scenesPath,
      JSON.stringify(
        {
          title: dossier.title,
          width: 1920,
          height: 1080,
          fps: 30,
          voice,
          speed: options.speed ?? 1.06,
          scenes,
        },
        null,
        2,
      ) + '\n',
    );

    // 1. Kokoro TTS narration + exact frame-accurate timeline.json
    await execFileAsync(
      caps.kokoroPython,
      [caps.narrateScript, '--scenes', scenesPath, '--out', buildDir],
      { timeout: 180_000, maxBuffer: 8 * 1024 * 1024 },
    );

    const timelinePath = path.join(buildDir, 'timeline.json');
    const timeline = JSON.parse(await fs.readFile(timelinePath, 'utf8')) as {
      total_duration: number;
      scenes: Array<{ id: string; label: string; start: number; end: number; duration: number }>;
    };

    // 2. Write self-contained deterministic HTML motion-graphics deck
    const htmlPath = path.join(buildDir, 'index.html');
    await atomicWriteFile(htmlPath, buildMotionGraphicsHtml(deckData, timeline));

    // 3. Render 1080p MP4 via headless Chrome CDP + ffmpeg
    const fileName = `explainer-rev${dossier.revision}.mp4`;
    const posterFileName = `explainer-rev${dossier.revision}-poster.png`;
    const mp4Path = path.join(mediaDir, fileName);
    await execFileAsync(
      caps.kokoroPython,
      [caps.renderScript, '--html', htmlPath, '--timeline', timelinePath, '--out', mp4Path],
      { timeout: 300_000, maxBuffer: 8 * 1024 * 1024 },
    );

    // Copy opening hook QA frame as crisp poster thumbnail for instant preview before Play
    const hookQa = path.join(buildDir, 'qa', `${scenes[0]!.id}.png`);
    if (fsSync.existsSync(hookQa)) {
      await fs.copyFile(hookQa, path.join(mediaDir, posterFileName)).catch(() => {});
    }

    const chapters: VideoChapter[] = timeline.scenes.map((s) => {
      const matched = scenes.find((spec) => spec.id === s.id);
      return {
        id: s.id,
        label: s.label,
        startSec: Number(s.start.toFixed(2)),
        endSec: Number(s.end.toFixed(2)),
        narration: matched?.narration ?? '',
      };
    });

    const freshDossier = (await store.getDossier(slug)) ?? dossier;
    const ready: ExplainerVideo = {
      status: 'ready',
      fileName,
      durationSec: Number(timeline.total_duration.toFixed(2)),
      generatedAt: new Date().toISOString(),
      revisionAtRender: freshDossier.revision,
      voice,
      chapters,
    };

    await store.saveDossier({
      ...freshDossier,
      learning: { ...freshDossier.learning, explainerVideo: ready },
    });

    return ready;
  } catch (err) {
    const freshDossier = (await store.getDossier(slug)) ?? dossier;
    const failed: ExplainerVideo = {
      status: 'available',
      chapters: freshDossier.learning.explainerVideo?.chapters ?? [],
      error: err instanceof Error ? err.message : String(err),
    };
    await store.saveDossier({
      ...freshDossier,
      learning: { ...freshDossier.learning, explainerVideo: failed },
    });
    throw err;
  }
}
