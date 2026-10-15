# Jarvis backlog

Order: solid ground first, then voice feel, then the orchestrator.
Written 2026-10-14 from the code and the task results in ~/.hermes/jarvis/tasks/.

## Phase 0 — Solid ground

1. **Done (`3553ac2`).** **Commit the work.** `~/services/jarvis` had 17 changed or new files on top of `589d345`.
   `~/services/jarvis-web` is not in git; its only backup is `/tmp/jarvis-web-app.py.bak`.
2. **Done (`c553f97`).** **Per-turn timeline from the phone.** One log line per turn: VAD start/end, STT returned,
   first brain token, first audio, playback end, interrupt cause. A Talk-button tap writes no
   log line today, so the interrupts at 23:18:13 and 23:19:17 on 2026-10-13 have no known cause.
3. **Done (`99b7d9a`, `scripts/test-hold.mjs`).** **Repeatable voice test.** Task 1013-230336 fed clips to headless Chromium as a fake mic.
   Keep that as a script: fixed clips → expected transcript, turn breaks, no false interrupts.
4. [done 2026-10-14: jarvis-web cut to /stt] **One phone front end.** `jarvis-hud` and `jarvis-web` overlap. The HUD only calls
   jarvis-web `/stt`; `/talk` saw no requests (task 1013-225659). Merge them, or cut
   jarvis-web down to STT only.

## Phase 1 — Voice feels right

5. **Done, not heard on the phone (`8bb4ff9`).** **Static / white noise.** Up to five AudioContexts: `src/lib/audio.ts:27,50`, `clap.ts:72`,
   `sfx.ts:31`, `tts.ts:293`, `vad.ts:103`. Guess: phone browsers crackle when playback and an
   open mic run in separate contexts. Fix to try: one shared context.
6. **Done (`883af2f`).** **Replies cut short.** `tts.ts:655` `audio.onpause = finish` ends a sentence on any pause
   the phone triggers. Resume instead.
7. **Done (`83628a3`): only a stop word or his name counts while he is busy.** **False barge-in.** 7 of 25 interrupts on 2026-10-13 22:54–23:19 were room speech
   (task 1013-231900). Options: mic closed while Jarvis speaks unless held; an
   "addressed to Jarvis" check; a wake word.
8. **Done (`b61ef6e`, `4173486`): the assembler joins wake-word questions.** **End of turn.** Silero ends after 900 ms of silence; a pause over about 1 s still ends the
   turn. Try a check on whether the sentence sounds finished instead of a fixed timer.
9. **Done (`baf6313`): priming and first clause; STT is now the slow part.** **Latency.** Measure end-of-speech → first audio. Then stream TTS and speak sentence one sooner.
10. **Done (`bc26d50`, `3154e61`, `8101703`, gateway restarted).** **Small fixes.**
    - Hold-to-talk drops audio from before the press (1013-230336).
    - Autoplay `NotAllowedError` at 16:37 and 16:51 on 2026-10-13 (1013-233901).
    - Heartbeat for sockets that report OPEN but are dead (1013-074915).
    - Hermes `tts.openai.speed: 1.25` waits on a `hermes-gateway` restart (1013-232653).

## Phase 2 — Orchestrator

Facts from 2026-10-13: 8 tasks, about $7.60. 1013-230336 and 1013-231900 ran in
`jarvis-web` at the same time (23:19–23:22). 4 of 8 were the same voice cutoff. 1013-230336
ran 21 minutes with no progress shown. A crash still reads "done"; a reboot leaves "running".

**Know what runs and why**
11. Task record: title, why, folder, start/end, cost, turns, session id, parent task.
12. [done] Real states: queued, running, question, done, failed, stopped, stale (check the systemd unit).
13. [done, from the transcript] Live progress: `--output-format stream-json` → progress file; Jarvis can say the current step.
14. [done, queue] One task per folder: queue or warn.
15. [done] `delegate_stop`.
16. [done] Follow-ups resume the same task, for any done task. Keep each round's result
    (`answer` overwrites `result.json` today).

**Smooth handoff**
17. [done] Structured brief in `delegate_start`: goal, context, done test, limits.
18. [done, by tool rule] Check open and recent tasks before starting; resume a related one instead.
19. [done: brief context + last 3 folder results] Attach recent conversation turns and earlier results for the same folder.
20. [done] Daily session start: summary of running tasks, open questions, yesterday's results
    (today only waiting questions are injected, `bridge/server.mjs:878`).
21. [done, `board` tool] Task board blade: running tasks, folder, elapsed, current step; show, answer, stop.

**Later**
22. [done: #jarvis Discord via LifeBot; Hermes has no chat platform] Notify through the Hermes gateway when the HUD is closed.
23. [done: cost in delegate show] Budget or model per task, with cost reported.
24. Multi-step plans with dependencies.
25. Try Sonnet for the brain's dispatch decisions (default is `haiku`, `bridge/brain.mjs`).
26. Evaluate rats once a readable zip arrives (the 2026-10-13 Discord upload is encrypted).

**Work items (Jimmy, 2026-10-14):** a task system for his own work, not only Claude tasks.
- Source of truth: GitHub issues in the one master repo `Jimby3/backlog` (Jimmy's choice,
  2026-10-14). Ideas (`type/idea`) live there too; `items list` hides them.
- Jarvis adds items by voice. Brain dump: one ramble becomes several issues.
- Projects: each item has a `project/<name>` label. Autostart maps it to a checkout
  (`CHECKOUT` in `scripts/autostart.mjs`); any other project works in `wsl-workspace`.
- Auto-start: only issues labeled `auto`. One task at a time. The task works on a branch,
  pushes it, and opens a PR that closes the issue. Jimmy merges. This is the only push
  allowed: task branches, never `main`/`hermes`, and never the `origin` remote of jarvis.
- Not wanted: priority, due dates, subtasks.

**Decisions (Jimmy, 2026-10-14, after the RATS write-up):**
- Storage: folders + `meta.json`. State is worked out each time (systemd unit + transcript +
  result), not stored, so there is little to keep. SQLite only if the board needs queries.
- Yes: 11–13, 15–21, 23 as cost report only (no budget limit).
- 14: queue the second task in a folder. No worktrees.
- 22: alert through the HUD and through Hermes when the HUD is closed.
- Plan step: big tasks write `PLAN.md` and wait for a spoken approval. Small tasks run directly.
- No: review step, 2-minute self-check, 24 (multi-step plans, revisit later), 25 (keep Haiku).
