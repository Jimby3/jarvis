// Checks the tasks panel feed (taskStatus in bridge/server.mjs) on a test bridge with fake tasks.
// Not the live bridge: it starts its own on 8797/8798 with a temporary DELEGATE_ROOT.
//   node scripts/test-tasks.mjs
import WebSocket from 'ws'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'test-tasks-'))
const dir = mkdtempSync(join(tmpdir(), 'test-tasks-dir-'))
// A transcript for the running task, so it has a current step.
const transcripts = join(homedir(), '.claude/projects/-tmp-test-tasks')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const units = []

function task(id, files) {
  mkdirSync(join(root, id))
  writeFileSync(join(root, id, 'dir'), dir)
  writeFileSync(join(root, id, 'task'), `Goal: test task ${id}`)
  writeFileSync(join(root, id, 'session'), `session-${id}`)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, id, name), text)
}
// A task runs while its systemd unit is active.
function run(id) {
  execFileSync('systemd-run', ['--user', '--quiet', '--collect', '--unit', `jarvis-task-${id}`, 'sleep', '120'])
  units.push(`jarvis-task-${id}`)
}

let failed = 0
const check = (name, ok, got) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(got)}`}`)
  if (!ok) failed++
}

task('tst-001', { done: '', 'result.json': JSON.stringify({ is_error: false, result: 'All good.' }) })
await sleep(1100) // delegate orders tasks by the mtime of their task file, in seconds.
task('tst-003', { queued: '' })
await sleep(1100)
task('tst-002', {})
await sleep(1100)
task('tst-004', { queued: '' })
mkdirSync(transcripts, { recursive: true })
writeFileSync(
  join(transcripts, 'session-tst-002.jsonl'),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { description: 'Run the tests' } }] } }) + '\n',
)
run('tst-002')

const bridge = spawn(process.execPath, ['bridge/server.mjs'], {
  env: { ...process.env, DELEGATE_ROOT: root, JARVIS_BRIDGE_PORT: '8797', JARVIS_MCP_PORT: '8798' },
  stdio: 'ignore',
})
try {
  await sleep(3000)
  const page = new WebSocket('ws://127.0.0.1:8797/ws', {
    headers: { 'tailscale-user-login': 'jimever333@gmail.com' },
    origin: 'http://localhost:5173',
  })
  const frames = []
  page.on('message', (raw) => frames.push(JSON.parse(raw)))
  await new Promise((r) => page.once('open', r))
  const next = async (type, ms = 12000) => {
    for (let i = 0; i < ms / 100; i++) {
      const at = frames.findIndex((f) => f.type === type)
      if (at >= 0) return frames.splice(at, 1)[0]
      await sleep(100)
    }
    return null
  }
  const row = (f, id) => f?.tasks?.find((t) => t.id === id)

  // 1. On connect: running with its step, queued with the count ahead, done last.
  // tst-002 runs but is listed after tst-003: it still counts as ahead.
  let f = await next('tasks')
  check('running task has goal and step', row(f, 'tst-002')?.state === 'running' && row(f, 'tst-002').step === 'step 1: Bash Run the tests', f)
  check('first queued task has 1 ahead', row(f, 'tst-003')?.ahead === 1, row(f, 'tst-003'))
  check('second queued task has 2 ahead', row(f, 'tst-004')?.ahead === 2, row(f, 'tst-004'))
  check('done task listed after the open ones', f?.tasks.at(-1)?.id === 'tst-001' && f.tasks[0].id === 'tst-002', f?.tasks.map((t) => t.id))

  // 2. The running task finishes and the next one starts: one push within the poll.
  writeFileSync(join(root, 'tst-002', 'result.json'), JSON.stringify({ is_error: false, result: 'Done.' }))
  writeFileSync(join(root, 'tst-002', 'done'), '')
  rmSync(join(root, 'tst-003', 'queued'))
  run('tst-003')
  frames.length = 0
  f = await next('tasks')
  check('finished task shows done', row(f, 'tst-002')?.state === 'done', row(f, 'tst-002'))
  check('next task shows running', row(f, 'tst-003')?.state === 'running', row(f, 'tst-003'))
  check('last queued task now has 1 ahead', row(f, 'tst-004')?.ahead === 1, row(f, 'tst-004'))

  // 3. No change: no push.
  check('no push without a change', (await next('tasks', 6000)) === null)

  // 4. A tap on a task: its detail comes back as a blade.
  page.send(JSON.stringify({ type: 'task-show', id: 'tst-003' }))
  // The end of tst-002 also sends its own blade: skip it.
  let blade
  for (let i = 0; i < 3 && blade?.id !== 'task-tst-003'; i++) blade = (await next('blade'))?.blade
  check('detail blade has the task and a Stop button', blade?.id === 'task-tst-003' && blade.html.includes('test task tst-003') && blade.html.includes('data-act="stop"'), blade)
  page.close()
} finally {
  bridge.kill()
  for (const u of units) execFileSync('systemctl', ['--user', 'stop', u], { stdio: 'ignore' })
  rmSync(root, { recursive: true, force: true })
  rmSync(dir, { recursive: true, force: true })
  rmSync(transcripts, { recursive: true, force: true })
}
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
