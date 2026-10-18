// Auto-start: work items labelled "auto" become Claude or Codex tasks, one per agent.
// agent/codex selects Codex. No agent label selects Claude.
//   node scripts/autostart.mjs      one pass (jarvis-autostart.timer runs it every 5 min)
// Each task runs in its own git worktree on branch task-<n>, from the remote's copy of the
// base branch, so the live checkout never changes. When the task ends, this script pushes
// the branch and opens a PR that closes the issue. Repos with no GitHub remote get a local
// commit and a comment on the issue. The task itself never pushes.
// State lives in the task folder (scripts/delegate): "issue" = the ref, "reported" = done here.
import { execFileSync } from 'node:child_process'
import { mkdirSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const HOME = process.env.DELEGATE_HOME ?? homedir()
const ROOT = process.env.DELEGATE_ROOT ?? join(HOME, '.hermes/jarvis/tasks')
const DELEGATE = process.env.DELEGATE_BIN ?? new URL('./delegate', import.meta.url).pathname
const TREES = join(HOME, '.hermes/jarvis/worktrees')
const OWNER = 'Jimby3'
// Items live in one repo. Their project/<name> label picks the local checkout.
// Any other project (lawn, trips, finance, ...) works in wsl-workspace.
const ITEMS = 'backlog'
const CHECKOUT = {
  jarvis: 'services/jarvis', hud: 'services/jarvis', tandem: 'code/tandem',
  scrollkeeper: 'services/discord-transcriber', 'discord-transcriber': 'services/discord-transcriber',
  'trading-desk': 'services/trading-desk', 'discord-hub': 'services/discord-hub', 'jarvis-web': 'services/jarvis-web', 'claude-improvement': 'code/claude-improvement',
}

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim()
const gh = (...args) => run('gh', args)
const git = (dir, ...args) => run('git', ['-C', dir, ...args])
const read = (d, f) => (existsSync(join(d, f)) ? readFileSync(join(d, f), 'utf8').trim() : '')
const state = (id) => run(DELEGATE, ['list']).split('\n').find((l) => l.startsWith(`${id} `))?.split(/\s+/)[1]

mkdirSync(ROOT, { recursive: true })
run(DELEGATE, ['next'])

// An old id (1014-151107) is a link to the renamed folder: skip it.
const tasks = readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()).map(({ name: id }) => ({ id, dir: join(ROOT, id) })).filter((t) => existsSync(join(t.dir, 'issue')))

// 1. Report every auto task that ended.
for (const t of tasks) {
  if (existsSync(join(t.dir, 'reported'))) continue
  const s = state(t.id)
  if (['running', 'queued', 'question', 'limited'].includes(s)) continue // a question shows on the HUD; Jimmy answers there
  const [repo, n] = read(t.dir, 'issue').split('#')
  const tree = read(t.dir, 'dir')
  if (!existsSync(join(t.dir, 'auto.json'))) continue
  const meta = JSON.parse(read(t.dir, 'auto.json'))
  let result = ''
  try {
    result = String(JSON.parse(read(t.dir, 'result.json')).result ?? '')
  } catch {}
  const ahead = Number(git(tree, 'rev-list', '--count', `${meta.base}..HEAD`))
  let note
  if (s !== 'done') note = `Jarvis task ${t.id} ended as **${s}**. No PR.\n\n${result}`
  else if (!ahead) note = `Jarvis task ${t.id} finished with no commit.\n\n${result}`
  else if (!meta.remote) note = `Jarvis task ${t.id} committed on local branch \`${meta.branch}\` in \`${tree}\` (this repo has no GitHub remote).\n\n${result}`
  else {
    if (meta.remote === 'origin' && ['jarvis', 'hud'].includes(meta.project ?? meta.repo)) throw new Error('Refused: Jarvis origin push')
    git(tree, 'push', '-u', meta.remote, meta.branch)
    const url = gh('pr', 'create', '-R', `${OWNER}/${meta.repo}`, '--base', meta.baseBranch, '--head', meta.branch,
      '--title', meta.title, '--body', `Closes ${OWNER}/${repo}#${n}\n\nJarvis task ${t.id}, agent ${read(t.dir, 'agent') || 'claude'}.\n\n${result}`)
    note = `Jarvis task ${t.id} opened ${url}.`
  }
  note = `[${read(t.dir, 'agent') || 'claude'}] ${note}`
  gh('issue', 'comment', n, '-R', `${OWNER}/${repo}`, '--body', note.slice(0, 60000))
  run(new URL('./notify', import.meta.url).pathname, [`Item ${repo}#${n}: ${note.slice(0, 1500)}`])
  writeFileSync(join(t.dir, 'reported'), note + '\n')
  console.log(`reported ${repo}#${n}: ${note.split('\n')[0]}`)
}

// 2. Remove a worktree once nothing in it needs keeping: no commit, or its PR merged or closed.
// A local-only commit (no GitHub remote) stays. Without --force, git keeps a tree with uncommitted work.
for (const t of tasks) {
  const tree = read(t.dir, 'dir')
  if (!existsSync(join(t.dir, 'reported')) || existsSync(join(t.dir, 'cleaned')) || !existsSync(tree)) continue
  if (!existsSync(join(t.dir, 'auto.json'))) continue
  const meta = JSON.parse(read(t.dir, 'auto.json'))
  const ahead = Number(git(tree, 'rev-list', '--count', `${meta.base}..HEAD`))
  const pr = ahead && meta.remote ? JSON.parse(gh('pr', 'list', '-R', `${OWNER}/${meta.repo}`, '--head', meta.branch, '--state', 'all', '--json', 'state'))[0]?.state : ''
  if (ahead && !['MERGED', 'CLOSED'].includes(pr)) continue
  const checkout = dirname(git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
  try {
    git(checkout, 'worktree', 'remove', tree)
    git(checkout, 'branch', '-D', meta.branch)
    writeFileSync(join(t.dir, 'cleaned'), `${pr || 'no commit'}\n`)
    console.log(`removed worktree ${tree}`)
  } catch (err) {
    console.log(`kept worktree ${tree}: ${String(err.stderr ?? err).trim().split('\n')[0]}`)
  }
}

// 3. Reserve one slot per agent. Limited tasks keep their existing worktree.
const occupied = new Set(tasks.filter((t) => ['running', 'queued', 'question'].includes(state(t.id)) && !existsSync(join(t.dir, 'reported')))
  .map((t) => read(t.dir, 'agent') || 'claude'))
const isLimited = (agent) => {
  const value = read(ROOT, `limit-${agent}`)
  return value !== '' && (!Number.isFinite(Number(value)) || Number(value) > Date.now() / 1000)
}
const tried = new Set(tasks.map((t) => read(t.dir, 'issue')))
const candidates = JSON.parse(gh('issue', 'list', '-R', `${OWNER}/${ITEMS}`, '--state', 'open', '--label', 'auto', '--limit', '200', '--json', 'number,title,body,labels,createdAt'))
  .map((i) => ({ ...i, repo: ITEMS, ref: `${ITEMS}#${i.number}` }))
  .filter((i) => !tried.has(i.ref))
  .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
for (const next of candidates) {
  const labels = next.labels.map((l) => l.name)
  if (labels.includes('agent/codex') && labels.includes('agent/claude')) continue
  let agent = labels.includes('agent/codex') ? 'codex' : 'claude'
  if (isLimited(agent)) agent = agent === 'claude' ? 'codex' : 'claude'
  if (isLimited(agent) || occupied.has(agent)) continue

  // 4. A worktree on branch task-<n>, then the task.
  const projects = labels.filter((l) => l.startsWith('project/')).map((l) => l.slice(8))
  const destinations = projects.filter((p) => p !== 'claude-improvement')
  if (destinations.length > 1) continue
  const project = destinations[0] ?? projects[0]
  const checkout = join(HOME, CHECKOUT[project] ?? 'personal/wsl-workspace')
  const remote = git(checkout, 'remote', '-v').split('\n').find((l) => !(l.startsWith('origin\t') && ['jarvis', 'hud'].includes(project)) && l.includes(`github.com`) && l.includes(`${OWNER}/`) && l.endsWith('(push)'))?.split('\t')[0] ?? ''
  const repo = remote ? git(checkout, 'remote', 'get-url', remote).match(/\/([^/]+?)(\.git)?$/)[1] : ''
  const baseBranch = git(checkout, 'branch', '--show-current')
  let base = baseBranch
  if (remote) {
    // Branch from the remote copy, so the PR holds only the task's commits.
    git(checkout, 'fetch', remote, baseBranch)
    base = `${remote}/${baseBranch}`
  }
  const branch = `task-${next.repo.toLowerCase()}-${next.number}`
  const tree = join(TREES, branch)
  git(checkout, 'worktree', 'add', '-b', branch, tree, base)
  const brief = `Work item ${next.ref}: ${next.title}

  ${next.body || '(no detail)'}

  You are in a git worktree on branch ${branch}. Do the work and commit it on this branch.
  Do not push, do not switch branches, and do not touch other checkouts. Jarvis opens the PR.`
  const out = run(DELEGATE, ['start', tree, brief, next.ref, '--agent', agent])
  const id = out.match(/^(?:started|queued|limited) ([a-z]+-[\d-]+)/)[1]
  writeFileSync(join(ROOT, id, 'issue'), next.ref + '\n')
  writeFileSync(join(ROOT, id, 'auto.json'), JSON.stringify({ repo, remote, base, baseBranch, branch, project, title: next.title }) + '\n')
  gh('issue', 'comment', String(next.number), '-R', `${OWNER}/${next.repo}`, '--body', `Jarvis started ${agent} task ${id} on branch \`${branch}\`.`)
  console.log(`started ${id} for ${next.ref}`)

  occupied.add(agent)
}
