// Checks the Claude Code approval hook (bridge/approvals.mjs) against a test bridge.
// Not the live one: with sir's page open, its cards would show on his HUD.
//   JARVIS_BRIDGE_PORT=8797 JARVIS_MCP_PORT=8798 node bridge/server.mjs &
//   node scripts/test-approvals.mjs [bridgePort] [mcpPort]
import WebSocket from 'ws'
import { appendFileSync, writeFileSync } from 'node:fs'

const [port = '8797', mcp = '8798'] = process.argv.slice(2)
const HOOK = `http://127.0.0.1:${mcp}/hook/permission`
const input = {
  session_id: 'test',
  cwd: '/tmp/approval-test',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf /tmp/approval-test', description: 'Delete the test folder' },
}
const post = (signal) =>
  fetch(HOOK, { method: 'POST', body: JSON.stringify(input), signal, headers: { 'content-type': 'application/json', 'x-tmux-pane': pane } }).then((r) => r.json())
// A pane id that tmux does not know: the card falls back to the folder name.
let pane = '%9999'

let failed = 0
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`)
  if (!ok) failed++
}

// 1. No page open: no decision, the session shows its own dialog.
check('no page -> no decision', JSON.stringify(await post()) === '{}')

const page = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
  headers: { 'tailscale-user-login': 'jimever333@gmail.com' },
  origin: 'http://localhost:5173',
})
await new Promise((r) => page.once('open', r))
const frames = []
page.on('message', (raw) => frames.push(JSON.parse(raw)))
pane = ''
check('not in tmux -> no decision', JSON.stringify(await post()) === '{}' && !frames.some((f) => f.type === 'approval'))
pane = '%9999'
const next = async (type) => {
  for (let i = 0; i < 50; i++) {
    const at = frames.findIndex((f) => f.type === type)
    if (at >= 0) return frames.splice(at, 1)[0]
    await new Promise((r) => setTimeout(r, 100))
  }
  return null
}

// 2. Approve from the page.
let reply = post()
let card = await next('approval')
check('card has id, source, command', Boolean(card?.id && card.from?.includes('approval-test') && card.command.includes('rm -rf')))
page.send(JSON.stringify({ type: 'approve', id: card?.id, choice: 'once' }))
let out = await reply
check('approve -> allow', out.hookSpecificOutput?.decision?.behavior === 'allow')
check('approve -> card withdrawn', (await next('approval-done'))?.id === card?.id)

// 3. Deny from the page.
reply = post()
card = await next('approval')
page.send(JSON.stringify({ type: 'approve', id: card?.id, choice: 'deny' }))
out = await reply
check('deny -> deny with message', out.hookSpecificOutput?.decision?.behavior === 'deny' && Boolean(out.hookSpecificOutput.decision.message))
await next('approval-done')

// 4. The session answers elsewhere and drops the request: the card goes.
const abort = new AbortController()
post(abort.signal).catch(() => {})
card = await next('approval')
abort.abort()
check('session gone -> card withdrawn', (await next('approval-done'))?.id === card?.id)

// 5. Answered in the terminal: the session keeps the request open, but its transcript gets the tool result.
const transcript = `/tmp/approval-test-${process.pid}.jsonl`
writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Removing the folder now.' }] } }) + '\n')
input.transcript_path = transcript
const held = new AbortController()
post(held.signal).catch(() => {})
card = await next('approval')
check('card shows what the session said', card?.context === 'Removing the folder now.')
appendFileSync(transcript, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: '' }] } }) + '\n')
check('answered in terminal -> card withdrawn', (await next('approval-done'))?.id === card?.id)
held.abort()

page.close()
process.exit(failed ? 1 : 0)
