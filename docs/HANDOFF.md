# Handoff — Jarvis voice polish (2026-10-14)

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

## Next, in order
1. **Item 2, per-turn timeline.** The page logs these events with one turn id: VAD start and
   end, STT sent and returned with the text, brain first token, first TTS audio, playback end,
   and the interrupt cause (hold press, barge-in, typed input, Talk tap, new question). The bridge
   writes JSONL, e.g. `~/.hermes/jarvis/turns.jsonl`. A feedback note (`src/ui/Feedback.tsx`,
   `bridge/server.mjs:886`) should also save the last ~3 turns' timeline, so a note becomes a
   bug report.
2. **Item 3:** a repeatable voice test. Headless Chromium with fake-mic WAV clips; task
   1013-230336 did this ad hoc. Assert transcripts, turn breaks, and no false interrupts.
3. **Item 5, static and white noise:** use one shared AudioContext (`audio.ts:27,50`,
   `clap.ts:72`, `sfx.ts:31`, `tts.ts:293`, `vad.ts:103`). Phone browsers, Safari especially,
   crackle with the mic open and several contexts at different rates. This cause is a guess
   until it is tested on the phone.
4. **Item 6:** `tts.ts:655` `audio.onpause = finish` ends a sentence on any system pause.
   Resume it, or end it only on a real stop.
5. **Item 7, false barge-in:** room speech became questions (7 of 25 interrupts on 2026-10-13,
   task 1013-231900). Note: task 1013-233901 says `onSpeechStart` returns early on
   `(pointer: coarse)`, so on the phone the cut comes from the transcript becoming a new
   question, not from speech start. Pick a policy and verify it.
6. **Items 8–10:** end-of-turn detection, first-audio latency (stream TTS), hold-to-talk losing
   pre-press audio, autoplay `NotAllowedError`, a heartbeat for dead sockets, and a
   `hermes-gateway` restart for its TTS speed.
7. **Item 4, decide later:** `jarvis-web` overlaps the HUD. The HUD uses only its `/stt`.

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
