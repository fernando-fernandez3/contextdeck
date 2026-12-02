# Background Daemon & Optional Local Media Plugin

## Background Daemon Environment (`launchd` / `systemd`)

For security, `cdeck daemon install` launches the background service via `/usr/bin/env -i` with a minimal `PATH` (`<node-bin>:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`) and explicit `HOME` and `CONTEXTDECK_HOME`. This prevents ambient `NODE_OPTIONS`, dynamic linker overrides, and unrelated interactive shell secrets from being inherited automatically.

If your local subscription CLIs (`claude`, `codex`, `agy`) live in `~/.local/bin` or a custom directory, or rely on custom environment files, either symlink them into `/usr/local/bin` / `/opt/homebrew/bin` or run `cdeck sync` / `cdeck serve` from your interactive shell when triggering LLM synthesis.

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
