// Self-check: a ping gets a pong, then one question through the running bridge. Prints every frame.
//   node scripts/test-bridge.mjs "Show the disk usage on a panel."
import WebSocket from 'ws'

const question = process.argv[2] ?? 'What is two plus two?'
const ws = new WebSocket('ws://127.0.0.1:8787/ws', {
  headers: { 'tailscale-user-login': 'jimever333@gmail.com' },
  origin: 'http://localhost:5173',
})
const start = Date.now()
const kinds = new Set()
ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'ping' })) // the page's heartbeat (src/lib/bridge.ts)
  ws.send(JSON.stringify({ type: 'ask', text: question, id: 't1' }))
})
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString())
  kinds.add(msg.type)
  console.log(((Date.now() - start) / 1000).toFixed(1), JSON.stringify(msg).slice(0, 400))
  // APPROVE=once or APPROVE=deny answers an approval card.
  if (msg.type === 'approval') ws.send(JSON.stringify({ type: 'approve', choice: process.env.APPROVE }))
  if (msg.type === 'done' || msg.type === 'error') {
    const ok = msg.type === 'done' && msg.text && kinds.has('pong')
    console.log(ok ? 'PASS' : 'FAIL', [...kinds].join(','))
    process.exitCode = ok ? 0 : 1
    ws.close()
  }
})
ws.on('error', (err) => { console.error('FAIL', err.message); process.exit(1) })
