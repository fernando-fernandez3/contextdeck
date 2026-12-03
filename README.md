# ContextDeck

**A self-updating 2-page Living Project Dossier for humans and multi-harness AI coding agents.**

ContextDeck watches your repositories zero-footprint, synthesizes durable project state across Claude Code, Codex, Antigravity, Cursor, and Git, and presents everything you need in **two focused pages**:

1. **State & Direction:** North Star, current health & momentum, an **Interactive Architecture & Data-Flow Explorer** (with animated step-through execution flows and clickable verified source previews), Now/Next/Blocked runway, and durable Architectural Decisions.
2. **Learn & Deep Dive:** Core Mental Models with annotated real-code traces, **Socratic Conceptual Mastery Checks** grounded in actual failure modes and tradeoffs, and an optional local **1080p Kokoro narrated motion-graphics explainer video** with synced chapters.

> Looking for the legacy v1 monorepo? It is preserved permanently on the [`v1-archive`](../../releases/tag/v1-archive) git tag.

---

## Key Capabilities

- **Zero-Footprint Auto-Sync by Default:** Stores boards under `~/.contextdeck/` (or `CONTEXTDECK_HOME`) without editing `.gitignore`, `CLAUDE.md`, or shared repo files. Pass `--in-repo` on `cdeck add` if your team wants a git-committed `.contextdeck/dossier.json` inside the repository.
- **Hybrid Auto-Synthesizer with Multi-CLI Failover:** Watches `.git/HEAD` and `.git/logs/HEAD` (including linked worktrees), runs a <300ms ground-truth file/export/commit scan, and synthesizes via your installed local subscription CLIs (`claude` -> `codex` -> `agy` -> deterministic offline fallback). Zero API keys or pay-per-token bills.
- **Progressive Disclosure (`Depth 1 / 2 / 3`):** Hover the top-right Layer icon (or press `[` / `]`) to switch between **1 · Glance**, **2 · Detail**, and **3 · Deep** (expanding all rationales, inline file paths, git commits, and full mental model code traces).
- **2-Way Inline Annotations:** Highlight any text on Page 1 or Page 2 to pin a **Note**, ask a grounded **Q&A**, or queue a **Request Change** synced to `LIVE_CONTEXT.md` and MCP (`annotation_list` / `annotation_resolve`).
- **Cross-Harness Continuity:** Read-only `--context-only` hooks inject `LIVE_CONTEXT.md` on `SessionStart` with zero prompt capture; `cdeck mcp --optional` connects cleanly in quiet standby mode in unbound checkouts.
- **File / Stdin Bot Updates (`cdeck pack apply`):** Apply structured Context Pack JSON or fenced-JSON Markdown updates directly from scripts, web chats, or automation bots.
- **Persistent Background Daemon:** `cdeck daemon install && cdeck daemon start` runs the loopback web UI (`127.0.0.1:4310`) and git auto-sync watcher via macOS `launchd` or Linux `systemd` with multi-process file locking and loopback Host/Origin CSRF guards.

---

## Quickstart

### Prerequisites
- Node.js `>= 20`
- `pnpm` (`12.23+`)

### Install & Build
```bash
git clone https://github.com/fernando-fernandez3/contextdeck.git
cd contextdeck
pnpm install
pnpm run build

# Put `cdeck` and `contextdeck` on your PATH globally (works on pnpm 12+)
mkdir -p ~/.local/bin
ln -sf "$PWD/dist/cli.js" ~/.local/bin/cdeck
ln -sf "$PWD/dist/cli.js" ~/.local/bin/contextdeck
```

> **Note (pnpm 12+):** `pnpm link --global` was removed in pnpm 12, so symlinking `dist/cli.js` into `~/.local/bin` is the cleanest cross-version setup and automatically picks up every `pnpm run build`.

### Synthesize Your First Project Board & Launch
```bash
# Attach and auto-synthesize any local git repo (zero edits to the repo)
cdeck add /path/to/your-repo --slug my-project

# Run the live UI + git auto-sync watcher in the foreground
cdeck serve --port 4310 --open

# Or install as a persistent background launchd/systemd service
cdeck daemon install --port 4310
cdeck daemon start --port 4310
cdeck open
```

---

## Daily Workflows

### Monorepo Scoping & Multi-Repo Projects
Target specific subdirectories inside a massive monorepo, prioritize files changed on your branch vs `main`, and include companion repos (such as deployment configs):
```bash
cdeck add /path/to/monorepo \
  --slug my-service \
  --path services/my-service \
  --path libs/shared-protocol \
  --extra-repo /path/to/deployment-configs:apps/my-service \
  --base-branch origin/main \
  --timeout 300
```

### Work-Laptop / Zero-Footprint Setup
Keep all board data in `~/.contextdeck` (or point `CONTEXTDECK_HOME` to a private git-synced directory) without modifying shared repository files:
```bash
# Connect a single checkout to an existing board
cdeck board attach <slug> /path/to/checkout
# Disconnect later
cdeck board detach /path/to/checkout

# Install read-only Claude Code hooks (delivers LIVE_CONTEXT.md on SessionStart, zero prompt capture)
cdeck hooks install --context-only

# If Claude login uses corporate endpoint env vars, preserve them safely in ~/.contextdeck/daemon.env (0600)
cdeck daemon install --port 4310 --preserve-env ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN,ANTHROPIC_MODEL
cdeck daemon restart --port 4310

# Global MCP registration (~/.claude.json or ~/.codex/config.toml):
#   command: "cdeck", args: ["mcp", "--optional"]
```

### Team-Shared Git-Committed Mode
Mirror `dossier.json` and `LIVE_CONTEXT.md` inside `<repo>/.contextdeck/`:
```bash
cdeck add /path/to/team-repo --slug team-app --in-repo
```

### Script & Bot Context Pack Updates
`cdeck pack apply` validates strictly (rejecting unknown keys instead of silently dropping fields) and merges `now`/`next`/`blocked` additively by default (pass `--replace-lists` or `"listMode": "replace"` only when deliberately replacing an entire list):
```bash
cdeck pack print --board my-project
cdeck pack apply ./update.json --board my-project
cat bot-summary.md | cdeck pack apply - --board my-project
```

### Optional Local 1080p Narrated Explainer Videos
If local Kokoro ONNX TTS, Google Chrome, and `ffmpeg` are installed, generate a narrated 1080p motion-graphics architecture explainer directly from any board's live dossier (or click **Generate Explainer Video** on Page 2):
```bash
cdeck video my-project --voice am_michael
```
See [docs/handlers.md](./docs/handlers.md) for daemon environment and local video plugin notes.

---

## Keyboard Shortcuts
- `1` / `2`: Switch between **State & Direction** and **Learn & Deep Dive**
- `[` / `]`: Decrease / increase Progressive Disclosure **Depth** (`1 · Glance`, `2 · Detail`, `3 · Deep`)
- `N`: Toggle **Inline Notes & Q&A** drawer
- `S`: Toggle **Cross-Harness Sessions** drawer
- `H`: Toggle **Auto-Sync History** drawer
- `Esc`: Close open drawers, popovers, or inline annotation bar

---

## Development & Verification
```bash
pnpm run typecheck
pnpm run build
pnpm test
```
