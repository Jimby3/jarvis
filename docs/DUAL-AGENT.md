# Dual-agent plan: Claude Code + Codex

Status: deployed from `dual-agent` to `hermes` with Jimmy's approval. Decided with Jimmy on 2026-10-18.

Repo: `/home/jimby/services/jarvis`. Relative paths in this file start there. The session itself
runs in `/home/jimby`, so use `git -C /home/jimby/services/jarvis` or absolute paths.

## Goal

Run backlog tasks on Claude Code (Claude Pro) and Codex CLI (ChatGPT Plus) through the existing
`scripts/delegate` and `scripts/autostart.mjs` pipeline. Neither plan has extra-usage credit, so
each agent stops at its limit.

## Decisions

| Area | Decision |
|---|---|
| Routing | When `project/claude-improvement` and another project label coexist, use the other project. Issue label `agent/codex` or `agent/claude` picks the agent. No label means Claude. |
| Failover | Claude hits its limit mid-task: hand the same task to Codex right away. |
| Both out | Task goes to state `limited` with the reset time. It restarts on the first agent that resets. One `#jarvis` alert when both are out. |
| Concurrency | `autostart` runs at most one Claude task and one Codex task at the same time. |
| Codex permissions | Full access: `codex exec --dangerously-bypass-approvals-and-sandbox`. |
| Shared context | Codex config `project_doc_fallback_filenames = ["CLAUDE.md"]`. `~/.codex/AGENTS.md` links to `~/.claude/CLAUDE.md`. Each skill in `~/.claude/skills/` links into `~/.codex/skills/`. |
| Collaboration | Manual only: `delegate review <id>`. The other agent reviews the branch diff and posts a PR comment (or issue comment with no PR). The original agent then gets the findings as a new round and fixes them on the same branch. |

## Work

### 0. Survey and suggest (do this first)

1. Read this plan, `scripts/delegate`, `scripts/autostart.mjs`, `scripts/items`, and `docs/BACKLOG.md`.
2. Read the open backlog: `scripts/items list`. Read the full body of each item that may suit you with `scripts/items show <ref>`.
3. Write `docs/DUAL-AGENT-SUGGESTIONS.md` with:
   - Gaps or risks in this plan, and a better way where you see one.
   - Backlog items that suit Codex (self-contained code work), with the reason for each.
   - Backlog items that suit Claude (ops, services, work that needs Jimmy's setup).
   - Items that are unclear, duplicated, or already done.
   - Where Codex fits best across all of Jimmy's work, not only the backlog. Read `/home/jimby/CLAUDE.md`
     for the project list. Name the projects, services, and kinds of work where Codex is the better
     agent, and where Claude stays better. Give a reason for each.
   - An evaluation of the workspace setup: the CLAUDE.md files, skills, hooks (`~/.claude/settings.json`),
     MCP servers (`~/.claude.json`), systemd units, and folder layout. Say what is unclear, stale,
     duplicated, or hard for an agent to use, and what to change. Read only. Never print secrets.
   - Other improvements to the pipeline you would make.
4. Do not edit, label, or close any issue. Suggest only.
5. If a suggestion changes a decision in the table above, stop after this step and wait for Jimmy.
   Otherwise, commit the file and go on to step 1.

### 1. Shared context

1. Add `project_doc_fallback_filenames = ["CLAUDE.md"]` to `~/.codex/config.toml`. Keep the `[tui]` section.
2. Link `~/.codex/AGENTS.md` to `~/.claude/CLAUDE.md`.
3. Link each folder in `~/.claude/skills/` into `~/.codex/skills/`. Do not touch `~/.codex/skills/.system`.
4. Check the setting name against `codex --help` and the installed version (`codex-cli 0.163.0`). If it is wrong, find the right one. Do not guess.

### 2. `delegate`: an agent per task

1. Store the agent in the task folder: file `agent`, value `claude` or `codex`.
2. `delegate start <dir> <task> [item] [--agent claude|codex]`. Default `claude`.
3. `launch` runs Claude as today, or Codex with `codex exec --json --dangerously-bypass-approvals-and-sandbox`.
   Resume a later round with `codex exec resume <session>`. Find how Codex reports its session id and result.
4. Write the Codex result to `result.json` in the same shape the rest of the script reads: `result`, `is_error`, `session_id`.
   `state`, `show`, `notify`, and `autostart.mjs` must work with no change for either agent.
5. `step` reads the Codex transcript when the agent is `codex`, or prints nothing.
6. `list` and `show` print the agent.

### 3. Limit detection and failover

1. Find the exact text or exit code each agent gives when its usage limit stops it. Record it in this file.
2. Claude stops on its limit: write `limit-claude` with the reset time in `$ROOT`, then hand the task to Codex.
   The Codex prompt holds the original prompt, the Claude session's last result text, and `git status` plus `git diff` of the folder.
3. Codex stops on its limit: write `limit-codex` with the reset time.
4. While an agent's `limit-*` file is current, new tasks for it go to the other agent.
5. Both limited: the task gets state `limited`. Send one `#jarvis` alert with both reset times.
6. `next` (or the timer) restarts `limited` tasks on the first agent whose reset time passed.

### 4. `autostart.mjs`

1. Read `agent/codex` or `agent/claude` from the issue labels. Pass `--agent` to `delegate start`.
2. Allow one running task per agent, not one in total.
3. Put the agent in the issue comment and the PR body.

### 5. `delegate review <id>`

1. Refuse when the task is `running` or `queued`.
2. Start a new task for the other agent in the same worktree. Prompt: review `git diff <base>..HEAD`, report findings, change no code.
3. Post the findings as a PR comment, or as an issue comment when there is no PR.
4. Then start a new round of the original task with the findings: "Fix these review findings on this branch."

### 6. `items`

1. `items auto <ref> [claude|codex]` adds `auto`, plus `agent/<name>` when given.

### 7. Docs

1. Update the usage block at the top of `delegate` and `autostart.mjs`.
2. Update the Jarvis HUD row in `/home/jimby/CLAUDE.md` with one line about Codex.

## Tests

Extend `scripts/test-delegate.sh`. Use fake `claude` and `codex` scripts through `DELEGATE_CLAUDE` and a new `DELEGATE_CODEX`. Cover:

1. A task for each agent reaches `done`.
2. A Claude limit hands the task to Codex.
3. Both limits make the task `limited`, and it restarts after the reset.
4. `review` posts findings and starts a fix round. Fake `gh` for this.
5. `autostart` runs one task per agent at once.

Also run `node scripts/test-bridge.mjs`. Both must pass before the work is done.

## Rules for the builder

- Work on a new branch `dual-agent` from `hermes`. Commit there. Do not push. Never push to `origin`.
- Do not restart `jarvis-hud.service` or `jarvis-autostart.timer`. Do not run real tasks against the backlog.
- Keep the change small. Reuse the existing state files and functions.
- When a fact about Codex is unclear, check `codex --help` or the docs. Write open questions at the end of this file and stop.

## Limit signals (fill in)

- Claude Code 2.1.302: subscription rejection uses `You've hit your limit` with a `resets` display.
  The installed SDK also defines assistant error `rate_limit` and `rate_limit_event` with `resetsAt` epoch seconds.
  The adapter requires a failed result. A nonzero exit alone never means subscription exhaustion.
- Codex CLI 0.163.0: `turn.failed.error.message` starts with `You’ve hit your usage limit.`.
  The reset suffix is `try again at <local time>` or a dated local timestamp.
  The CLI can instead emit `try again later`, without a reset timestamp.
  The adapter accepts straight and curly apostrophes. It preserves ordinary authentication failures.

Evidence: installed Claude executable and SDK declarations, `codex exec --help`, and `codex exec resume --help`.
Codex sources: [versioned error definitions](https://github.com/openai/codex/blob/rust-v0.163.0/codex-rs/protocol/src/error.rs).
JSON events: [official non-interactive documentation](https://learn.chatgpt.com/docs/non-interactive-mode).
Fallback setting: [official configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).
No real exhaustion request was made.

## Build notes

- Jimmy retained the original shared-context symlinks after the survey.
- Jimmy approved `/home/jimby/services/jarvis-dual-agent` as the build worktree.
- The build did not restart services or push. Jimmy later authorized deployment and pushing to `jimby`.
- Shared context changes live outside git, in `~/.codex`.
- `/home/jimby/CLAUDE.md` records the Codex support and the deployment status.
- Limit files store retry times as epoch seconds. Known resets supply the retry time.
- When the reset is unknown, retry after five minutes. Keep `limit_reset: unknown` in the result.
- A repeated limit starts another five-minute delay. The timer checks eligibility every five minutes.
- Retries do not repeat the both-limited alert. A successful agent round clears the alert marker.
- Manual tasks record their starting commit for review. Older tasks need a `base` file if no metadata supplies it.
- Each round uses a distinct transient unit. This avoids collisions while the previous unit finishes its notifications.
- Tests use fake agents and GitHub commands. They never execute real backlog tasks.

## Open questions

- Which existing issues need acceptance checks before Jimmy updates their status? See the survey.

## Validation

- `bash scripts/test-delegate.sh`: passed. Includes fake Claude, Codex, GitHub, and scheduler tests.
- `node scripts/test-bridge.mjs`: passed against the running bridge with the default arithmetic question.
- Shell syntax, JavaScript syntax, and `git diff --check`: passed.
- Build validation used no live backlog task or GitHub mutation.

## Deployment

- Fast-forward the live `hermes` checkout from `dual-agent`. Push both branches only to `jimby`.
- Both user services require the installed Node and Codex directory on PATH.
- The `dual-agent-path.conf` drop-ins add `~/.nvm/versions/node/v24.14.1/bin` and `~/.local/bin`.
- Pause `jarvis-autostart.timer` during rollout. Reload systemd and restart `jarvis-hud.service`.
- Run both required tests. Restore the timer after checks pass. Do not manually start backlog tasks.
