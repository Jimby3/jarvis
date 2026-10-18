# Dual-agent survey

Survey date: 2026-10-18. The original survey follows. No issue changed and no backlog task started.

## Original decision-change suggestion

I recommend changing the shared-context decision. Share portable skills selectively instead of linking every Claude skill into Codex.
The installed skills include `synced`, while global instructions name Claude-specific tools, models, memory, and a `scout` subagent.
A symlink shares text, but does not provide those capabilities. Keep a short Codex adapter with explicit equivalents and unsupported features.
Keep the CLAUDE.md fallback proposal, subject to verification against the installed CLI.
Leave `.system` untouched. Check destination collisions and broken links before installing selected skills.

Jimmy retained the original symlink decision. He approved a separate build worktree.
He chose the other project label when `claude-improvement` also exists.
The other table decisions can remain. Suggestions below clarify their implementation.

## Plan gaps and implementation sequence

1. Keep labels as the routing input. Reject conflicting agent labels instead of silently choosing one.
2. Keep one active task per agent, plus the existing folder lock. Review must acquire the same folder lock.
3. Serialize scheduler decisions. Two timer or CLI invocations must not claim the same agent slot.
4. A Claude limit can hand off immediately only when the Codex slot is free. Otherwise queue the handoff.
5. Store session identifiers per agent. Never resume a Claude UUID as a Codex session.
6. Preserve each round's prompt, result, agent, and transcript before failover or review.
7. Use structured limit signals where available. Distinguish subscription exhaustion from authentication, network, and ordinary task failures.
8. Store reset times with an explicit timezone. Unknown reset times need a documented retry policy, not an invented timestamp.
9. Enforce review's no-change instruction and check the worktree afterward. A prompt alone cannot guarantee this with full access.
10. Skip a fix round when review has no findings. Keep the original agent identity separate from a temporary failover agent.

Build context first, then agent execution, limits, scheduling, review, items, and docs, as proposed.
Use fake binaries for every scheduler, posting, and limit test. Never exercise production autostart as a test.
Exact CLI behavior, session events, and limit messages remain unverified. Do not fill the plan's limit signals from guesses.

## Backlog suited to Codex

These recommendations concern bounded implementation work. Existing approval requirements and dependencies still apply.

| Issues | Suggested work and reason |
|---|---|
| #114 | Trace transcript storage and rendering, then fix truncation. Clear visible acceptance test. |
| #42 | Migrate Tandem one component at a time after Jimmy decides the migration run. Type checks and tests bound the work. |
| #4, #41 | Source audit and targeted auth/socket tests. Report evidence for each check. Respect the external skill approval gate. |
| #37 | Review LifeBot's message-to-process boundary. A bounded source review suits a second agent. |
| #26 | Add structured LifeBot run logging. Clear input, output, and duration assertions. |
| #22, #32 | Write service probes and evaluator contracts. Let Claude handle deployment and service-specific operational checks. |
| #27, #29 | Build status JSON and the service display from fixtures. Let Claude wire live host checks. |
| #28 | Implement voice-attachment handling and transcription tests after its prerequisite and latency measurement. |
| #19 | Build reproducible offline backtest code once bar coverage and adjustment rules are established. |
| #126, #131 | Reuse verified minute-bar code for specified strategies, baselines, slippage, and split-period tables. Dependencies must finish first. |
| #122 | Implement limit handling with fake watcher and desk responses after collecting actual signals. |
| #107 | Add and test a scheduled-restart suppression marker. Claude should validate the live restart behavior. |
| #133 | Implement the health receiver parser using supplied sample exports. Claude should handle channel setup and interface binding. |
| #16 | Implement provenance rules and ingest tests on copies. Jimmy must judge the resume comparison. |

## Backlog better kept with Claude or Jimmy

| Issues | Reason |
|---|---|
| #43, #30, #36, #5, #6 | Installation, pairing, tmux, hooks, or local browser setup needs the existing operational context and explicit decisions. |
| #44, #31, #12 | Service migration and morning-brief validation span deployed services and phone behavior. |
| #101, #23, #111 | Claude context measurements, session history, persona choices, and memory acceptance depend on that environment. |
| #17 | Gmail access, current job-search intent, and approval of application edits require Jimmy's context. |
| #8, #10, #11, #20, #102 | Personal ranking, project definition, interface judgment, and council comparison need Jimmy's evaluation. Codex can prepare artifacts. |
| #34, #35, #33 | Approval policy, budget selection, and lessons acceptance need established LifeBot logs and Jimmy's choices. |
| #115, #38, #124 | Explicit account, track, probation, or elapsed-time conditions remain. Do not start implementation as a shortcut around them. |
| #129 | Blocked until Jimmy names a niche. Codex can build the page after product facts and success criteria exist. |
| #121, #106 | Broad trading projects need a slice-level brief and a check of existing implementation before another builder starts. |
| #7 | Claude already has the holdings context and configured Alpaca MCP. Codex can help with sourced data transformations. |
| #14, #13, #15, #21, #24 | Conditional experiments. Check their stated prerequisites and value before spending implementation time. |

These are workflow recommendations, not claims that one model inherently outperforms another.

## Stale, overlapping, or unclear items

- #113 appears implemented in `delegate`: issue-based IDs, migration, and compatibility links exist. Its title says GitLab, but its body says GitHub.
- #104 has a `notify` command and task notifications. Check delivery and remaining HUD behavior before treating the whole issue as unfinished.
- #105 has `docs/APPROVALS.md` and an installed permission hook. Verify the intended acceptance case before deciding completion.
- #108 overlaps this dual-subscription plan. Retain any broader experiment scope until Jimmy reviews it.
- #109 mixes implemented memory changes, deployment checks, trading answers, and a model decision. Reconcile those separately.
- #121 says build the desk, while the home index says slices 1–6 are built. Survey the remaining scope first.
- #31 and #44 describe earlier trials. The current index says Hermes runs cron while the HUD uses its own brain.
- #116 requires approval cards and no bypass mode. That conflicts with assuming every button can use the proposed full-access Codex route.
- #126 and #131 refer to task 27, meaning the embedded task number in #19. Use issue refs alongside legacy task numbers.
- Several issues have two project labels. Autostart currently takes the first label, so trading work can land in `claude-improvement`.
- `items list` limits output to 50. A separate read-only query found additional open items, including #10, #8, #7, #6, #5, and #4.
- `docs/BACKLOG.md` still says one task total and no worktrees. Current autostart creates worktrees. Update those notes when building.
- The delegate slug map still uses `fitness`, but the home index records the rename to `health`.

I read the full bodies of the open non-idea issues through `items show`, including items beyond the list's first 50.
No completion claim above substitutes for an acceptance test. No issue should be closed from this survey alone.

## Codex across Jimmy's workspace

| Project or service | Best Codex contribution | Where Claude stays the better starting point |
|---|---|---|
| Tandem | Components, migrations, tests, API and database fixes. | Existing product context and Jimmy's design review. |
| Jarvis HUD | Delegate adapters, scheduler logic, rendering bugs, bridge tests. | Live voice checks, phone approvals, persona, deployment. |
| Discord Hub / LifeBot | Parsers, channel handlers, process boundaries, regression fixes. | Bot accounts, Discord configuration, live routing and restarts. |
| Discord Transcriber | Isolated Node rewrite slices and transcription fixtures. | Reconciling the unfinished rewrite and deployed containers. Leave the known tunnel failure alone. |
| Jarvis web / Kokoro | STT client contracts, audio fixtures, reproducible latency harnesses. | Device listening tests and running inference services. |
| Trading desk | Offline analysis, risk-loop tests, retry handling, log tools. | Accounts, configured MCP access, desk operations, strategy decisions. |
| Print Organizer | Reconcile source and deployment differences, then implement bounded fixes. | Decide the canonical version before deployment. |
| Bracketeer | Voting and bracket logic with deterministic tests. | Discord configuration and container deployment. |
| Hermes Agent | Narrow plugin compatibility and cron contract tests. | Installed gateway state, persona, migration decisions. |
| Claude Improvement | Implement selected experiments and record reproducible comparisons. | Claude-specific context audits and Jimmy's rankings. |
| Mealie / Trek | Backup scripts, restore checks, API helpers. | Existing MCP workflows and service operations. Trek lacks a documented backup job. |
| Media / game servers / Steam scrapers | Config validation, monitoring scripts, consolidation proposals. | VPN, ports, worlds, schedules, live changes and rollout. |
| Finance / health / lawn / resume / vacation planning | Calculations, provenance tools, data validation, document utilities. | Personal decisions, existing memories, account integrations and conversations. |
| Host ops | Testable probes and script fixes. | Host networking, systemd rollout, credential-backed integrations. |

Leave archive projects dormant unless requested. Redleg Brewery is explicitly inactive and is not a target.

## Workspace evaluation

### Context and folder layout

The `code`, `services`, `personal`, `ops`, and `archive` split is clear. Source versus deployment needs stronger local markers.
Print Organizer has known source/deployment divergence. Jarvis lacks a root `CLAUDE.md`; its home-index entry carries substantial operational detail.
Add a short project entry point with branch policy, test commands, service boundaries, and links to detailed docs.
The home index and `ops/docs/home-index-detail.md` duplicate service and lifecycle facts. Make the index authoritative for current state.
Keep historical details dated. Resolve the old `fitness` references after the health rename.
Claude's per-folder memories are not supplied by merely linking its global instruction file. Summarize essential project facts in tracked context.

### Skills and hooks

Claude currently has nine skill folders. Codex currently has only `.system` and no global `AGENTS.md`.
Inspect individual skill assumptions before sharing them. Keep Claude-only synced material and capability names out of a universal contract.
The installed `PermissionRequest` hook targets loopback port 8788 at `/hook/permission`.
That confirms Claude's hook setup, not Codex approval integration. Full-access Codex should be described accurately in the HUD.
Settings contain permissions, environment, plugins, and status-line configuration. This survey inspected keys and hook metadata without printing values.

### MCP servers

Configured Claude servers are Trek over HTTP, Alpaca through `uvx`, and Gmail through `npx`.
Their presence in `.claude.json` does not establish availability in Codex.
The Gmail command differs from the home index's description of an absolute Node path. Verify the actual launch environment before changing documentation.
Keep credentials in their current protected configuration. Do not copy environment blocks into shared context or the repository.
Choose required integrations individually rather than assuming skill links reproduce them.

### Systemd

The HUD runs `bridge/server.mjs` from this checkout. Autostart runs `scripts/autostart.mjs` here every five minutes.
Both use an absolute Node v24 path. Delegate tasks use transient user units.
Changing this checkout's scripts affects the next timer invocation even without restarting the timer.
Plan integration work around that fact. A separate build worktree would reduce exposure during implementation.
Use isolated task roots and fake process commands for tests. No service or timer was restarted during this survey.

## Other pipeline improvements

- Add read-only pagination to backlog discovery so routing reviews cover every open item.
- Define one canonical checkout label, with explicit handling for multiple project labels.
- Make issue comments and PR creation idempotent across scheduler crashes.
- Retain a structured task-to-PR link for review posting. Do not infer a PR from result prose.
- Avoid reporting `limited` as a terminal failure. Preserve it through reporting and worktree cleanup.
- Derive task base branches from explicit project configuration. The checked-out builder branch must not accidentally become the next task's base.
- Preserve the prohibition on pushing Jarvis's `origin` in code, rather than relying only on prose.

## Open questions

1. Accept selective portable skills and a Codex adapter instead of blanket global symlinks?
2. Which concrete work, if any, remains for #104, #105, #109, #113, and #121?
3. Which project label is authoritative when an issue has two?
4. What retry policy should apply when an authentic limit response omits its reset time?
5. Should implementation use a separate worktree so the active timer cannot execute partial edits?

The build status and remaining questions belong in `DUAL-AGENT.md`.
