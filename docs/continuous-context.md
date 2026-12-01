# Continuous context

Native capture has a narrowly enrolled Linux x86_64 Codex 0.164.0 path. It uses the official interactive TUI, native hook trust, a protected dedicated profile, the normal queue processor and the existing store journal. Independent implementation review is required before shipping this path. Public Codex, Cursor and Claude hook observations can also be enrolled separately as described below; their generic payloads do not attest human authorship. Portable human ingest remains available. The existing workspace setting **Automatically accept captured decisions** defaults to ON. Turning it OFF makes new evidenced commitments proposed. Turning it ON does not accept existing proposals.

Start without changing project files:

```sh
cdeck init --dir /absolute/project --zero-footprint my-project
cdeck serve --dir /absolute/project
```

This starts the shared board, not automatic capture. Follow **Protected Codex enrollment** below for the supported native path, or use explicit portable ingest. Hook setup alone does not enable automatic decision extraction.

The profile root must be a canonical owned directory. Use separate bindings for each local clone, linked worktree and account profile. Nested repositories do not inherit an ancestor binding. Global hooks ignore unmapped or ambiguous multiroot projects. User setup merges owned entries only. Uninstall those entries with `cdeck capture setup claude-code personal --uninstall --dir /absolute/project`.

The same user-local setup installs `scoped-hook` delivery alongside capture. Codex and Claude Code receive context at SessionStart and UserPromptSubmit; Cursor receives it at sessionStart and postToolUse. Delivery binds one explicit canonical project, profile and board, ignores environment board overrides, and lazily registers already-open sessions. A profile/enrollment change creates a separate delivery identity. These are trusted local configuration boundaries, not remote account attestation.

At startup, delivery sends a bounded current pack. On later hooks, it sends changed revisions in bounded chronological groups and advances the cursor only after stdout drains. Partial packs and unavailable context remain unacknowledged, with a visible retry/pending notice. Large backlogs can require multiple hooks; Cursor delivery has no additional 60-second throttle in this enrolled path. A stdout handoff does not prove host/model consumption. Cursor's documented prompt-submit hook does not provide additional context, so no-tool next-turn delivery still needs a verified supported interface. Semantic capture additionally requires an explicit subscription selection. Enrollment authorizes bounded project content updates; it never changes source origin.


Hooks spool bounded owner-only events. The server or `cdeck capture process` processes them outside the chat. The fixture-tested Claude hook-native pipeline requires the documented `prompt_id` shared by `UserPromptSubmit` and `Stop`, an explicit non-continuation Stop, and canonical project/session metadata in the owned source. Prompt, turn, generation and branch references are retained when supplied. Text equality and transcript role labels never establish authority. The documented hook contract does not establish native source-account identity. The legacy protected native runner therefore retains its capability gate; the enrolled observation path below uses bounded local source authorization without claiming account or human attestation. Synthetic fixture tests do not establish native compatibility.

Unenrolled Codex and Cursor native capture remain unsupported. Cursor discovery remains available independently. The enrolled Codex path below is separate from the legacy hook adapters. Native contextual approvals remain unprocessed when their antecedent cannot be established; direct commitments retain default-ON acceptance. No private stores or invented Cursor role/content adapters are used.

The deterministic extractor recognizes bounded commitments such as “Use SQLite”, “We will keep local storage”, and “We decided to keep SQLite for the local cache”. Investigation, hypothetical and conditional instructions remain unprocessed. Competing choices with the same explicit “for” topic are visible proposed conflicts. This is a bounded grammar, not general language understanding. Catch up exposes provenance and conflict review; corrections require the displayed version, and activating a supersession requires the displayed target version. Undo is audited compensation and preserves receipts.

Direct human ingest does not trust role labels embedded in pasted text:

```sh
cdeck capture ingest --dir /absolute/project --request-id stable-request-001 --text 'Use SQLite for local storage.'
cdeck capture status
cdeck capture process --dir /absolute/project
cdeck capture retry
```

Capture receipts, cursor state, decisions and question records use the existing workspace transaction journal. Replacement or truncation of source history conflicts instead of resetting identity. Late sources and witnesses retry with bounded exponential backoff without another Stop. Twelve unsuccessful attempts produce a visible blocked status with explicit retry. Hook-native prompts avoid dependence on final transcript flushing; a bounded source header supports long sessions. All processed prompts, including nondecisions, retire from the spool; durable receipts and discovery registrations are separate.

## Public hook observation enrollment

Enroll the ordinary client profile separately from a protected Codex profile:

```sh
cdeck capture bind-profile codex observed /absolute/user-profile --observe --dir /absolute/project
cdeck capture setup codex observed --dir /absolute/project
cdeck capture status
```

Use `cursor` or `claude-code` for their respective adapters. The profile directory is an explicitly selected local routing boundary; this path does not read its transcripts. Hooks record only bounded prompt/response/terminal fields from the public contract. Review and trust installed hooks using the host's normal interface. Existing logins and protected enrollment remain separate, and a protected profile ID cannot be replaced by `--observe`.

The versioned adapters require Codex `turn_id`, Cursor `generation_id`, or Claude `prompt_id` plus native session identity. Cursor also observes `afterAgentResponse` and requires a successful terminal status. Missing stable fields and contradictory callbacks produce actionable diagnostics. Exact callbacks deduplicate; cancellation, background activity and continuation cannot masquerade as completed human turns. See the official [Codex hook contract](https://learn.chatgpt.com/docs/hooks), [Cursor hook contract](https://cursor.com/docs/hooks) and [Claude hook contract](https://code.claude.com/docs/en/hooks).

Observations remain private, scoped by board and turn, with up to 1,000 active turns per workspace and eight witnesses per turn. Processing advances through at most 20 turns per pass. A full active directory stops new observations with a diagnostic. `capture retry` retries blocked processing without deleting witnesses or board receipts.

For subscription-backed semantic extraction, see [ChatGPT subscription capture](subscription-capture.md). Its app-owned OAuth connection and explicit project selection feed the normal capture loop. This does not upgrade unknown hook origin to human authority. Native live authorization and generation validation remain open.

Run `cdeck capture archive --dir /absolute/project` to free active capacity by retaining completed or ignored turns in the private `observations/archive` directory. This covers every enrolled board in the selected workspace. Use `--turn <source-hash>` to select the exact source shown by `capture status`. The command reports archived, recovered, skipped and blocked counts. Pending, conflicted, damaged or changed-enrollment turns remain active. Completed turns require a matching canonical receipt; archiving never performs extraction or changes decisions, receipt identities or undo history.

Archived witnesses are kept indefinitely; this frees queue capacity, not disk space. Exact late callbacks remain deduplicated without recreating active work. A different late callback is retained for review (within the original eight-witness bound) and cannot change an archived disposition. This also applies when an ignored stop arrives before its prompt or response. Archive publication interrupted after moving evidence is recovered by rerunning the command. No automatic deletion or archive compaction is provided; do not delete evidence or change profile IDs to reset consumption history.

For ordinary Codex CLI sessions, optionally select the installed executable and its existing Codex home when enrolling:

```sh
cdeck capture bind-profile codex observed /absolute/user-profile --observe --dir /absolute/project \
  --history-binary /absolute/codex --codex-home /absolute/codex-home
```

Adding history to the same enrolled profile preserves its binding and all earlier receipts. You can omit `--account-hash` during this history-only update to preserve the existing account binding. Explicitly changing the account hash or other routing requires deliberate re-enrollment. The Codex home is selected separately from the routing profile; credentials are neither copied nor replaced. The processor uses only public initialization, metadata and turn-history reads, without starting/resuming a conversation or asking a model to generate anything. It checks the returned home, project and session, reads up to 400 turns in ascending order twice, and requires matching prompt/final hooks for both the current turn and its immediate predecessor. The combined response bound is 4 MiB and the process deadline is 30 seconds.

New completed turns retain immutable preceding context before extraction. Existing consumed turns keep their original two-message representation. Missing, changed or ambiguous history stays blocked without a grammar fallback. This initial contract covers root CLI threads with completed single-text turns and final answers; attachments, forks, steering, delegated turns and compaction boundaries need additional support. Cursor and Claude observations still lack a verified cross-turn history adapter. Frozen context remains in the private archive with the source witnesses, including after undo.

**Observation enrollment is source authorization, not human attestation.** After explicit subscription selection, the normal worker can accept actual commitments from completed enrolled turns with ON; OFF and uncertain intent remain proposals. Source witnesses bind canonical project/board/profile enrollment, prompt IDs and exact retained evidence, including frozen history. The decision drawer preserves unknown origin and names the enrollment basis. Previously consumed proposals and undone decisions are never promoted on upgrade or replay. Native callback and host-consumption verification remain acceptance gates. Known scheduled/background/tool/synthetic markers are excluded. An interface that does not distinguish invocation origin cannot establish human authorship; no such claim is made.

## Artifact review and refresh

Catch up keeps artifact coverage review reachable after acknowledging changes. **Needs review** means evaluation coverage is missing or changed. **Outdated** means a referenced decision was superseded, deprecated or rejected. Still accurate checks the exact displayed artifact and relevant decision identity. Tagged dependencies define an inferred relevance scope; unknown scope includes all accepted decisions. Untagged decisions have unknown relevance and remain reviewable even when an artifact has a tagged scope.

```sh
cdeck coverage list --dir /absolute/project
cdeck coverage confirm diagram diag_001 DISPLAYED_EVALUATION_HASH --dir /absolute/project
cdeck job retry job_001 --dir /absolute/project
```

RefreshJob is the worker claim/publication authority. Missing handlers or reported local dependencies produce blocked status. Queueing a video does not mean it has rendered. Accepted decisions do not authorize automatic narration. Existing automatic document/Mermaid choices remain separate. Claims guard artifact content/version and accepted-decision context; stale results cannot publish after a decision correction or undo.

## Local starter handlers

```sh
cdeck worker starter
# Review the generated user-local worker.yaml.
cdeck worker trust
cdeck starter --dir /absolute/project
cdeck worker --once --dir /absolute/project
```

The starter quiz uses current accepted decisions and preserves attempts during refresh. The narrated slide-video handler needs `ffmpeg`, `ffprobe` and a local font. On macOS it defaults to installed `say` speech synthesis with the Samantha voice and Arial. Other systems default to the loopback narration endpoint `http://127.0.0.1:8880/v1/audio/speech`, voice `af_heart`, and DejaVu Sans. Setting `CONTEXTDECK_NARRATION_URL` selects the HTTP engine on either platform; `CONTEXTDECK_NARRATION_ENGINE` can explicitly select `http` or `macos-say`. Trusted worker environment settings can also set `CONTEXTDECK_NARRATION_VOICE` and `CONTEXTDECK_VIDEO_FONT`. Slides are rasterized from escaped text before encoding, so FFmpeg does not require the optional `drawtext` filter. No remote or paid narration fallback exists. Segments are at most 500 characters. WAV format, non-silence, duration and rendered audio/video streams are validated. Narration is cached by content and settings.

## Runner configuration and limits

```sh
cdeck runner configure codex question --model gpt-6-astra --reasoning high --enable
cdeck runner configure codex backfill --model gpt-6-astra --reasoning high
cdeck runner trust
cdeck runner capabilities
```

Models are explicit per mode under the existing user-local trust hash. There is no cheaper-model substitution or extra argv field. Configuration changes invalidate trust. A separately configured native Codex transport supports fresh question/backfill with ChatGPT subscription auth, an explicit per-mode model and reasoning, validated effective configuration, bounded filesystem reads and denied tool writes/network. It pins the native executable digest below. Resume, session_sync and change_request remain disabled. Deterministic fixture capabilities do not enable this transport. Final independent implementation review remains a release gate. Grok execution stays disabled until a real binary and OS permission boundary have been established. Its documented `--sandbox read-only` alone is not a proof of enforcement. MCP and portable context transfer remain available. Claude reasoning flags and Antigravity model selection are not enabled without a verified command contract.

## Portable surfaces and services

```sh
cdeck export --dir /absolute/project --output /outside/project/context.html
cdeck export --capabilities
cdeck export --dir /absolute/project --format cursor-canvas --output /outside/project/context.canvas.tsx
cdeck export --dir /absolute/project --format cursor-canvas --output /outside/project/context.canvas.tsx --watch
cdeck daemon install --dir /absolute/project
cdeck daemon start --dir /absolute/project
cdeck daemon status --dir /absolute/project
cdeck daemon restart --dir /absolute/project
cdeck daemon stop --dir /absolute/project
cdeck daemon uninstall --dir /absolute/project
```

Portable export is an inert HTML snapshot with board revision and a content hash. Exported content has no command authority.

The Canvas format generates native `.canvas.tsx` source using the public `cursor/canvas` authoring SDK. It shows the canonical revision, decisions, tasks, diagram sources, media, quiz attempt counts and refresh status. Live sessions and their hierarchy remain on the board because their activity does not increment the canonical board revision. Content is rendered as plain text; it cannot supply imports, actions, network requests or commands. Quiz answers and runtime paths are omitted. This is a read-only projection, not a second board or an HTML webview.

Choose a destination explicitly, outside the project in zero-footprint mode. Repeating the export updates only a matching managed projection. Manual edits, another board's file and older snapshots are rejected. Prior files are retained in the adjacent `.canvas.tsx.history` directory, including edits made during publication. Review and remove old recovery directories when the 100-entry bound is reached. `--watch` polls the canonical board once per second and regenerates source on revision changes; Ctrl-C stops it. An error exits visibly and preserves existing content; any recovery path is printed. Its displayed revision remains a snapshot, not a delivery acknowledgment.

The installed Cursor version must support the public SDK and native Canvas authoring. The [vendor Canvas documentation](https://cursor.com/docs/agent/tools/canvas) describes **View: Open Canvas**; the [vendor plugin](https://github.com/cursor/plugins/blob/main/pr-review-canvas/skills/pr-review-canvas/SKILL.md) points to its local Canvas skill for creation and file-path conventions. Follow those installed instructions for discovery/opening. ContextDeck does not assume a private registry path or an undocumented reveal command. Source generation alone does not establish that the host has discovered, rendered or refreshed a Canvas; those capabilities need native verification for the installed version.

Daemon installation is an explicit action. Linux uses a user systemd unit; macOS uses a LaunchAgent. The unit contains canonical installed resource paths, a minimal environment and no bearer token. The service binds loopback and uses existing private authentication. Restart reloads the installed definition and starts a stopped service. On macOS, status distinguishes a running PID from a loaded job waiting to start or recovering from a failure. WSL without a user service manager must use the foreground server. Unit tests inject service executors and never operate host daemons. Native lifecycle verification must use a disposable workspace and its own service identity. The supervisor polls capture independently of refresh handlers, with one in-flight operation per loop. Private `.runtime/daemon-health.json` records each loop's latest activity and bounded error; capture continues while a video renders. Shutdown waits for both loops and cancels active handlers before releasing the supervisor lock.


## Semantic extraction integration

Core exposes `extractAndCommitSemanticCapture` for a selected subscription transport and `commitSemanticCapture` for validated extraction receipts. The ordinary observation queue uses the explicitly selected app-owned subscription transport; without a selection it retains pending work. The legacy protected native lane still uses its existing grammar. Installing this version alone does not enable semantic capture.

Extraction runs outside the store lock over normalized source messages and accepted decisions. The strict result permits only decisions/questions, intent, content, topical tags, exact evidence quotes and observed replacement/conflict references. It cannot supply roles, origin, authority, commands or runner settings. Entire anchor messages are retained as evidence; approval needs the preceding assistant proposal. Unenrolled unknown-origin input and ambiguous intent remain proposals. Enrolled submitted prompts can authorize actual decisions while keeping unknown authorship visible; the adapter verifier rechecks enrollment and evidence under the commit locks. Each prior decision has one complete replacement. The transaction rechecks source integrity, accepted context, replacement versions and the current automatic-accept setting before journaling entities and the receipt together.

Durable retirement includes ignored messages, so extractor upgrades and retries cannot resurrect them or undone decisions. Multiple candidates from one source message have distinct stable receipt identities. A bounded extraction window sits over the existing cumulative source receipt, retaining prior hashes and dedup identities across windows; it cannot skip unconsumed input. Large backlogs must supply bounded terminal prefixes on the same stream. Source history transitions and transport isolation remain the adapter's responsibility. No transport fallback or execution permission is granted by this interface.

## Protected Codex enrollment

Use a canonical Git repository with its own `.git` directory and no `.codex` project layer. Linked worktrees, inherited Git roots, resume/fork/import/rollback/compaction and ambiguous steering are explicitly unsupported in this lane. The native executable must be the Linux x86_64 0.164.0 build with SHA-256 `b93f6811d3f653f0fb83be4050d857fb9abbb111dfa2ce160563327daff7f306` (upstream source `6aaac694803004a63c6f393d153c96d22521a6b9`). A version label or JavaScript launcher is insufficient.

```sh
cdeck init --dir /absolute/project --zero-footprint project-name
cdeck capture enroll-codex work /private/dedicated-codex-profile \
  --dir /absolute/project --binary /absolute/pinned/native/codex \
  --model YOUR_MODEL --reasoning YOUR_REASONING
# Log into this dedicated profile using the official client and ChatGPT.
CODEX_HOME=/private/dedicated-codex-profile /absolute/pinned/native/codex login
cdeck capture launch-codex work --dir /absolute/project
```

Review the installer-generated capture and delivery hooks in the native hook-review UI. Do not bypass hook trust. The installed launcher starts the ordinary capture processor in the background while the official TUI owns the terminal; it installs no daemon. Normal project writes remain available. Profile, store, mapping, spool and receipts stay outside the writable project, with denied tool filesystem and socket access. No repository instructions or configuration files are installed. Use an owner-private ContextDeck home and profile, outside runtime/system directories. Install ContextDeck itself and its runtime dependencies outside every registered writable project. Enrollment, re-enrollment and launch require exactly the generated ContextDeck hook document, or the recognized legacy capture-only document. Explicit re-enrollment upgrades a legacy document; launch still verifies its enrolled hook hash. Dedicated-profile `config.toml` accepts only the existing narrow native-persisted project trust, hook trust state and presentation preferences; extra configuration, events, commands or hook options are rejected rather than merged or blessed by a new hash. The observer installation, dependency trees (including resolved workspace/pnpm links) and Node executable are checked against all registered writable projects again on launch. This protects installed code from the restricted model, not from replacement by the trusted owner. After moving an installation or changing Node paths, remove the old generated hooks with the user-scoped hook uninstaller and enroll a fresh dedicated profile; arbitrary hook definitions are never imported.

This is a trusted local OS-owner/client contract. It establishes submission through the enrolled local interface, not remote account attestation. Root, a malicious owner, a compromised unsandboxed same-UID process, replaced trusted code or an owner-authorized removal of the protection are outside that contract. Sandboxed model tools remain inside the threat model. Do not switch accounts or edit the dedicated profile outside the controlled owner workflow; after an account switch, re-enroll to rotate authority epoch. Routine credential refresh does not change message identity.

Only explicit `cli` sessions, `user` turn triggers, aligned native user-content provenance and matching prompt witnesses authorize input. Exec, subagent and hook/harness messages cannot authorize decisions. Terminal completion is required; partial tails and late witnesses remain pending and retry without another hook. Parsing is incremental in 256 KiB chunks with a 1 MiB record bound, 32 pending turns, 20,000 normalized messages and a 16 MiB fresh-thread limit. Historical prefixes are rehashed within that bound to detect same-inode edits. Rewritten, replaced, oversized or unsupported history blocks explicitly. Both native prompt and Stop events schedule durable work. After 32 failed attempts, or an unsupported/unsafe source, the event receives an abandoned disposition and leaves the active spool. Its complete private witness and reason remain in `capture-abandoned`, with a replay tombstone in `capture-receipts`; `capture status` reports the count and `capture retry` restores retained evidence without another human message. Retention is capped at 10,000 events; at that bound new terminal work remains visibly blocked until the owner exports and reviews the evidence. There is no silent evidence deletion. Keep the foreground server or worker running for retries after the TUI exits.

The journal atomically stores pending progress, terminal receipts, all retired message identities and resulting entities. Retired nondecisions cannot be reconsidered on parser upgrades. Undo/rejection and epoch changes do not reset the replay namespace. Contextual approvals require the actual adjacent native assistant message; intervening tool/hook content prevents inferred adjacency.

## Ephemeral subscription transport

In the existing trusted user-local `runners.yaml`, configure `runners.codex.binary` to the pinned native executable, `runners.codex.native.scratchRoot` to the dedicated owner-private `CONTEXTDECK_HOME/native-runs` directory (create it with mode 0700), and `runners.codex.native.authFile` to an owner-private ChatGPT credential file. Set both `model` and `reasoning` explicitly under each enabled `modes.question` and `modes.backfill`. Run the existing `cdeck runner trust` after editing. No model is selected as a product default.

The transport uses a fresh private profile and empty context directory, a minimal environment, disabled hooks/extensions/skills and project documentation, and `project_root_markers=[]`. Native effective layers and mandatory requirements are checked before a thread starts; incompatible hosts fail without stripping policy or retrying unsandboxed. Empty MCP tables are not used as deletion overrides. The transport provisions only a non-refreshing `chatgptAuthTokens` access snapshot, never the source refresh token. It requires a JWT expiry beyond the requested timeout, preflight allowance and clock margin, checks again before starting the request, and fails closed when expiry is missing or too near. Refresh the source in its dedicated persistent login owner and retry; do not copy a refresh-capable login into disposable profiles. Concurrent runner snapshots cannot rotate that owner’s refresh token. Canonical descriptor, owner, private mode and single-link checks reject credential symlinks, hardlinks and parent aliases. Interactive enrollment and launch use the same checks. Native profiles and runner state must be outside every mapped writable project. Tools have only runtime and supplied-context reads. A guardian pipe prevents native startup until lease registration and kills its process group when the parent dies, including SIGKILL; preflights use the same parent-lifetime guard. Access copies are removed on ordinary completion/cancellation, and the next runner invocation recovers private dead leases. `/tmp` is not a fallback. Native acceptance evidence uses separate, operator-local synthetic workspaces. Machine-specific acceptance harnesses and credential paths are not distributed in the repository. Guarded deterministic tests require no provider credentials.

The question/backfill transport uses the pinned native app-server stdio protocol with a fresh ephemeral thread, explicit model/reasoning, and the same effective permission configuration used by preflight. Publication requires a complete `final_answer` agent item and a matching successfully completed thread/turn; malformed, truncated, interrupted, commentary-only and tool-only responses fail. Answers above the existing 190,000-character consumer ceiling also fail instead of being published after truncation. The pinned `exec --json` and `--output-last-message` serializers discard assistant phase and cannot establish that contract, so they are not publication transports. Normal question, document and Mermaid consumers receive plain final text through the existing dispatch and claim/CAS publication paths. [Official app-server protocol](https://learn.chatgpt.com/docs/app-server) describes agent message phases and external ChatGPT tokens; the exact pinned implementation is checked separately.

### Source session ancestry

An ordinary Codex observation profile with an explicitly selected public history reader also queues metadata inspection at enrolled start/next-prompt delivery hooks. The background capture loop reads the exact native thread and its immediate parent twice through `thread/read` with `includeTurns: false`. It does not run a model or require a subscription capture grant.

Compatible metadata must expose `id`, `sessionId`, `cwd`, `cliVersion`, `source`, `parentThreadId` and `forkedFromId`. The adapter distinguishes a fork from a spawned subagent, verifies both project roots, and links only sessions already registered under the same project, profile, enrollment revision and board. The shared tree `sessionId` is never substituted for the thread's own identity. Missing parent registrations remain pending; incompatible metadata and conflicting or cyclic links remain blocked. Inspect these states with `cdeck capture status --dir /absolute/project`. Pending or blocked metadata retries after one minute; successful inspection is retained across reopen. Changing the selected reader creates a separate inspection identity.

Ancestry does not establish human authorship or acknowledge board delivery. Unknown observations remain proposals, and the semantic history reader still rejects forked/delegated histories. Cursor and Claude hook parent strings are not used as ancestry evidence. Native callback coverage must be verified separately for each installed host; deterministic payload tests alone do not establish it.

### Grok Build lifecycle registration

The documented Grok Build Terminal UI hooks use `hookEventName`, `sessionId`, `cwd`, and `workspaceRoot`. They do not document context-injection output, prompt/final-message correlation, or parent lineage. The versioned `grok-build-hooks-v1` adapter therefore records session presence only. It neither captures decisions nor acknowledges delivered context; new sessions start at revision zero. Native compatibility remains unverified until an installed Grok Build client emits these callbacks. This is separate from Grok Bot cloud MCP.

For an already enrolled zero-footprint project, create the user profile directory if needed and run:

```sh
mkdir -p "$HOME/.grok"
cdeck capture bind-lifecycle grok-build local "$HOME/.grok" --dir /absolute/project
cdeck capture setup grok-build local --dir /absolute/project
```

Setup owns only `~/.grok/hooks/contextdeck-local.json`, containing `SessionStart` and `UserPromptSubmit`. It preserves unrelated files and refuses to overwrite edited entries. Remove that file through `capture setup grok-build local --dir /absolute/project --uninstall`. Nondefault `GROK_HOME` is rejected because its hook-directory semantics have not been verified. Use the native client's normal hook inspection/trust flow; no provider request is needed for installation.

Both supplied paths must resolve to the same enrolled canonical project; nested repositories, other profiles, and sessions rebound to a different board are rejected. Prompt text, parent claims and actor claims are discarded. The hook emits no context stdout. Project-scoped `setup grok` MCP remains available separately. For zero-footprint setup, use the named fixed-board registration below. Neither configuration installation nor fixture callbacks establish native host consumption.

### Named Grok MCP registrations

For an enrolled Grok Build profile, install one explicitly named server per canonical project and board:

```sh
cdeck capture setup-grok-mcp local --dir /absolute/project
# Remove by the exact name printed during setup, including after enrollment revocation:
cdeck capture remove-grok-mcp contextdeck-main-0123456789abcdef
```

Setup merges only its owned table into `~/.grok/config.toml` and records the fixed project, profile, board ID and enrollment revision privately under the ContextDeck home. It does not infer the target from host CWD, repository URLs or environment board settings. Each named server can read and update only its enrolled board. Re-enrollment requires deliberate setup and reconnection. Unrelated configuration and edited registrations are preserved. No project files or Grok subprocess are created by setup.

Select the appropriate named server in the host. This is explicit board access, not automatic routing from the current chat's project. Scoped MCP preserves same-board session links and checks membership under mutation/cursor locks. Local file import, repository mirrors and resource subscriptions are unavailable in this scoped mode; URL media and normal board tools remain available. Native Grok host loading and model consumption require separate verification. This does not expose a public endpoint or enable Grok Bot cloud connectivity.
