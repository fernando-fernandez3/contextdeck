# Background Daemon & Optional Local Media Plugin

## Background Daemon Environment (`launchd` / `systemd`)

For security, `cdeck daemon install` launches the background service via `/usr/bin/env -i` with a minimal `PATH` (`<node-bin>:~/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`) and explicit `HOME` and `CONTEXTDECK_HOME`. This prevents ambient `NODE_OPTIONS`, dynamic linker overrides, and unrelated interactive shell secrets from being inherited automatically.

### Corporate Endpoints & Env-Based CLI Login (`daemon.env`)
If your local CLI (`claude`, `codex`, or `agy`) authenticates via environment variables (such as `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, or custom proxy variables) rather than the macOS keychain, snapshot only those variables into `$CONTEXTDECK_HOME/daemon.env` (`0600`):

```bash
cdeck daemon install --port 4310 --preserve-env ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN,ANTHROPIC_MODEL
cdeck daemon restart --port 4310
```

You can also edit `~/.contextdeck/daemon.env` directly (`KEY=VALUE` lines). ContextDeck loads it automatically before every locked-down CLI synthesis run (`claude -p --tools "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' --setting-sources "" --no-session-persistence` inside an isolated empty temp directory).

If a background synthesis fails (auth expired, quota hit, or timeout), ContextDeck **preserves your existing board content untouched**, refreshes only git metrics, and displays a non-destructive warning banner until auth is restored.

### Synthesis Timeout
Override the default 5-minute CLI synthesis timeout via `--timeout <seconds>` or `CONTEXTDECK_SYNTH_TIMEOUT_MS` in `daemon.env`.

### Managing the Daemon
```bash
cdeck daemon install --port 4310
cdeck daemon start --port 4310
cdeck daemon status --port 4310
cdeck daemon restart --port 4310
cdeck daemon stop --port 4310
cdeck daemon uninstall
```

Logs are written to `$CONTEXTDECK_HOME/logs/daemon.out.log` and `$CONTEXTDECK_HOME/logs/daemon.err.log`.

---

## Optional Local Kokoro Motion-Graphics Explainer Plugin

ContextDeck works 100% out of the box without any external media tools (zero errors on air-gapped or corporate machines). When local Kokoro ONNX TTS + headless Chrome + `ffmpeg` are present, Page 2 unlocks **Narrated Architecture Explainer** generation (`cdeck video <slug>`).

### Expected Paths (Overridable via Environment Variables)
- `CONTEXTDECK_KOKORO_PYTHON`: defaults to `~/.local/share/kokoro/venv/bin/python`
- `CONTEXTDECK_VIDEO_SKILL_DIR`: defaults to `~/.gemini/config/skills/idea-to-video/scripts` (containing `narrate.py` and `render.py`)
- Browser: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on macOS
- Muxer: `ffmpeg` on `PATH`

When `cdeck video <slug>` runs, ContextDeck:
1. Extracts the current board's North Star, state, architecture subsystems, primary execution flow, key decisions, and direction into `scenes.json`.
2. Synthesizes frame-accurate Kokoro narration + `timeline.json`.
3. Builds a self-contained deterministic HTML motion-graphics deck driven purely by `window.seek(t)`.
4. Renders `explainer-rev<N>.mp4` (1080p) and copies the opening frame to `explainer-rev<N>-poster.png` so the Page 2 player shows an instant crisp thumbnail before playback.
