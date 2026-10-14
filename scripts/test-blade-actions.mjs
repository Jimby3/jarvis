// Checks the blade buttons that run on the bridge (approve, done) against a test bridge.
// Fake tasks, a fake claude and a fake gh: no real task, issue or HUD page is touched.
//   node scripts/test-blade-actions.mjs
import WebSocket from 'ws'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PORT = '8797'
const T = mkdtempSync(join(homedir(), '.cache/blade-test-')) // delegate refuses folders outside $HOME
const ROOT = join(T, 'tasks')
const PLAN = '9999-000001'
const DONE = '9999-000002'
const sh = (file, body) => {
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(file, 0o755)
}
const task = (id, files) => {
  mkdirSync(join(ROOT, id), { recursive: true })
  for (const [name, text] of Object.entries({ dir: join(T, 'a'), session: crypto.randomUUID(), started: '', done: '', ...files })) {
    writeFileSync(join(ROOT, id, name), text)
  }
}
mkdirSync(join(T, 'a'))
mkdirSync(join(T, 'bin'))
task(PLAN, { task: 'Plan test', 'question.md': 'Approve this plan?\n- one\n- two\n- three', result: '' })
task(DONE, { task: 'Done test', 'result.json': JSON.stringify({ is_error: false, result: 'All done.' }) })
// Fake claude: keep the prompt it was resumed with.
sh(join(T, 'claude'), `printf '%s' "$2" > "${T}/answered"; echo '{"is_error": false, "result": "ok"}'`)
sh(join(T, 'notify'), 'true')
// Fake gh: one open item in the jarvis repo until it is closed.
sh(
  join(T, 'bin/gh'),
  `case "$1 $2" in
  "issue list") [[ "$*" == *Jimby3/jarvis* && ! -e "${T}/closed" ]] && echo 'jarvis#7  Test item  []' ;;
  "issue close") echo "$*" > "${T}/closed" ;;
esac
true`,
)

const bridge = spawn(process.execPath, ['bridge/server.mjs'], {
  env: {
    ...process.env,
    JARVIS_BRIDGE_PORT: PORT,
    JARVIS_MCP_PORT: '8798',
    DELEGATE_ROOT: ROOT,
    DELEGATE_CLAUDE: join(T, 'claude'),
    DELEGATE_NOTIFY: join(T, 'notify'),
    PATH: `${join(T, 'bin')}:${process.env.PATH}`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
bridge.stdout.on('data', (d) => (log += d))
bridge.stderr.on('data', (d) => (log += d))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
for (let i = 0; i < 50 && !log.includes(`:${PORT}`); i++) await wait(100)

let failed = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`)
  if (!ok) failed++
}

const page = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, {
  headers: { 'tailscale-user-login': 'jimever333@gmail.com' },
  origin: 'http://localhost:5173',
})
const frames = []
page.on('message', (raw) => frames.push(JSON.parse(raw)))
await new Promise((r) => page.once('open', r))
const next = async (test) => {
  for (let i = 0; i < 100; i++) {
    const at = frames.findIndex(test)
    if (at >= 0) return frames.splice(at, 1)[0]
    await wait(100)
  }
  return null
}
const acted = (id) => next((f) => f.type === 'acted' && f.id === id)

const plan = await next((f) => f.type === 'blade' && f.blade.id === `task-${PLAN}`)
check('plan question blade has an Approve button', /data-act="approve" data-ref="9999-000001"/.test(plan?.blade.html))
const done = await next((f) => f.type === 'blade' && f.blade.id === `task-${DONE}`)
check('finished task blade has a Done button', /data-act="done" data-ref="9999-000002"/.test(done?.blade.html))

// Done on a board item closes the issue and redraws the board.
page.send(JSON.stringify({ type: 'act', id: 'a1', blade: 'board', act: 'done', ref: 'jarvis#7' }))
check('done -> ok', (await acted('a1'))?.ok === true)
check('done -> gh issue close', readFileSync(join(T, 'closed'), 'utf8').includes('issue close 7 -R Jimby3/jarvis'))
const board = await next((f) => f.type === 'blade' && f.blade.id === 'board')
check('board redraws without the item', Boolean(board) && !board.blade.html.includes('jarvis#7'))
check('board shows Approve on the plan task', /data-act="approve" data-ref="9999-000001"/.test(board?.blade.html))

// Approve from a task blade resumes the task. No board is sent to a page that did not tap the board.
page.send(JSON.stringify({ type: 'act', id: 'a2', blade: `task-${PLAN}`, act: 'approve', ref: PLAN }))
check('approve -> ok', (await acted('a2'))?.ok === true)
for (let i = 0; i < 50 && !existsSync(join(T, 'answered')); i++) await wait(100)
check('approve -> task resumed with the approval', existsSync(join(T, 'answered')) && readFileSync(join(T, 'answered'), 'utf8').includes('Approved. Implement the plan.'))
await wait(500)
check('no board pushed for a task blade tap', !frames.some((f) => f.type === 'blade' && f.blade.id === 'board'))

// A wrong ref is refused, not run.
page.send(JSON.stringify({ type: 'act', id: 'a3', blade: 'board', act: 'approve', ref: 'jarvis#7' }))
check('bad ref -> refused', (await acted('a3'))?.ok === false)
page.send(JSON.stringify({ type: 'act', id: 'a4', blade: 'board', act: 'start', ref: 'jarvis#7' }))
check('act that needs Jarvis -> refused', (await acted('a4'))?.ok === false)

page.close()
bridge.kill()
for (let i = 0; i < 50 && existsSync(join(T, 'answered')) && !existsSync(join(ROOT, PLAN, 'done')); i++) await wait(100)
rmSync(T, { recursive: true, force: true })
if (failed) console.log(log.slice(-2000))
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
