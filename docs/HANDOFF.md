# Handoff — Jarvis voice polish (2026-10-14)

Updated at the end of the 2026-10-14 home-server session. See "Done" and "Next".

From a Claude Code session on Jimmy's WSL laptop. Continue the work here, on home-server.

## What Jimmy wants
- **Polished talking experience first, above everything else.** Voice in and out has to feel
  smooth and reliable on his phone. Orchestrator work (docs/BACKLOG.md Phase 2) comes after.
- He said: "You can figure it out and what's best." Make the calls yourself. Ask him only for
  real decisions: dangerous, irreversible, or a matter of taste.
- He talks only through Jarvis. Jarvis passes context on to Claude Code tasks.

## State
- Plan: `docs/BACKLOG.md`. Phase 0 = solid ground, Phase 1 = voice feels right.
- Item 1 is done. Commits: jarvis `3553ac2` (all of the 2026-10-13 work); jarvis-web is now a
  git repo (`0b7d086`). Both are local only: no remote, never push.
- Running services (systemd --user): `jarvis-hud` (bridge + built `dist/`, port 8787),
  `jarvis-web` (Faster-Whisper `/stt`, 8790), `hermes-gateway`, and a `kokoro-tts` container
  (127.0.0.1:8880). Tailscale serve: 443→8787, 8443→8790.
- Build only with `npm run build`: a bare `vite build` skips `vendor:vad`.
  Node comes from nvm: `/home/jimby/.nvm/versions/node/v24.14.1/bin`.
- Restarting `jarvis-hud` resets the brain session and drops the phone's socket. Say so when
  you restart it.

## Done on 2026-10-14 (home-server session)
Phase 1 items 2, 3, 5–10 are committed (`c553f97`..`8101703`). One commit per item.
- **Timeline:** `src/lib/timeline.ts`, `window.__turns`, `~/.hermes/jarvis/turns.jsonl`.
  A feedback note saves the last 3 turns.
- **Tests:** `node scripts/test-voice.mjs` (hands-free scene, 9 checks) and
  `node scripts/test-hold.mjs` (late press keeps the first word). Both run headless against
  the live HUD and pass.
- **Audio:** one shared AudioContext (item 5). A system pause resumes the sentence (item 6).
  A refused `play()` falls back to the shared context (autoplay).
- **Busy policy (item 7):** while he thinks or speaks, only a stop word or his name counts.
  Other speech is dropped as room speech.
- **End of turn (item 8):** wake-word text goes through the assembler, so "Jarvis, what is
  the tallest … mountain on Mars?" stays one question. `SILENCE_MS` stays 900.
- **Latency (item 9):** sentences are primed while the previous one plays. The first clause
  is spoken alone. Gap between sentences went from 7 s to about 1 s. First token to first
  audio went from 5.3 s to 2.7 s (headless).
- **Small fixes (item 10):** hold pre-roll (400 ms), socket ping/pong (20 s, drop after 5 s
  silence), `hermes-gateway` restarted for TTS speed 1.25.

## Task system (2026-10-14, later)
Built from Jimmy's answers to the RATS comparison. Decisions are in `docs/BACKLOG.md` Phase 2.
- `scripts/delegate`: state is worked out each time (unit + done file + result): queued,
  running, question, done, failed, stopped, stale. Session id set at launch, current step from
  the transcript, one task per folder (queue), stop, answers resume the same session, cost.
  Each task end posts to Discord `#jarvis` (`scripts/notify`, LifeBot token).
  Check: `bash scripts/test-delegate.sh`.
- `scripts/items`: work items are GitHub issues (jarvis, tandem, Scrollkeeper, wsl-workspace
  with a `project:<name>` label). Brain tools `items_*`; a brain dump becomes several issues.
- `board` brain tool: sticky blade with tasks and items; tap buttons Show, Stop, Start.
- `scripts/autostart.mjs`, `jarvis-autostart.timer` (user unit, 5 min): the oldest open issue
  labelled `auto` becomes a task in a worktree under `~/.hermes/jarvis/worktrees`, branch
  `task-<repo>-<n>` cut from the remote base. When it ends: push + PR that closes the issue.
  Repos with no GitHub remote (discord-hub, jarvis-web, local tandem) get a comment only.
- Not built: review step, self-check, multi-step plans, Sonnet. A worktree is removed once its
  PR is merged or closed, or when the task made no commit.
- Heartbeat checks: `node scripts/test-bridge.mjs` (pong) and `node scripts/test-heartbeat.mjs`.

## Findings
- Speech end to ask: 2.6–3.5 s. Silero waits 900 ms, then Whisper `small.en` int8 takes about
  2.5 s per clip (1.5 s standalone; server load is about 9 on 12 cores). `beam_size=1` gave
  no gain.
- Ask to first token: about 1.3 s. Ask to first audio: 2.7–4.5 s. Kokoro: 1.9 s for 17 words.
- Headless `play()` to `playing` is 0.7–1.3 s in the HUD but 2–5 ms in a plain page. Likely
  WebGL CPU load under swiftshader. The phone timeline will show the real value.
- Phone journal since 2026-10-13: 61 presses with server STT, 14 with the phone recogniser.
  Hands-free was always off, so Jimmy mostly uses hold to talk.

## Still needs Jimmy's phone
- Crackle with one shared context (item 5).
- Real system pauses (item 6) and the autoplay cause.
- Real gaps between sentences, and echo during barge-in.
- Read `turns.jsonl` and any feedback note after he uses it.

## Next
1. **Item 4 done:** `jarvis-web` serves only `/stt`. Jimmy must run
   `sudo tailscale serve --https=8443 off`.
2. **Phase 2, orchestrator** (docs/BACKLOG.md 11–26), after the phone results.
3. **Faster STT** if speech end to ask still feels slow: a smaller model, or a GPU.

## Evidence
- Task results: `~/.hermes/jarvis/tasks/1013-*/result.json` (`.result` field). The voice ones
  are 225659, 230336, 231900, 232653 and 233901.
- Logs: `journalctl --user -u jarvis-hud` (`[page]` lines come from the phone) and
  `journalctl --user -u jarvis-web`.

## Rules
- Commit each item on its own, with a clear message. Never push.
- No live voice test can be done from the server. Say plainly what is verified in simulation
  and what still needs Jimmy's phone.
- Jarvis's own task runner (`scripts/delegate`) may run other tasks in these folders. Check
  `scripts/delegate list` before you edit, to avoid two writers at once.
