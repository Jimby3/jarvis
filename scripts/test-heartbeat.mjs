// Heartbeat self-check (src/lib/bridge.ts): the live HUD in headless Chromium.
//   node scripts/test-heartbeat.mjs
// 1. Pongs arrive: a probe keeps the socket. 2. Pings are swallowed: the probe drops the
// socket after 5 s and the page opens a new one.
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import WebSocket from 'ws'

const URL_ = process.env.JARVIS_URL ?? 'https://home-server.tail7ea870.ts.net/'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const chrome = spawn('/snap/bin/chromium', ['--headless=new', '--no-sandbox', '--remote-debugging-port=9343',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  `--user-data-dir=${homedir()}/shots/voicetest/profile-heartbeat`, 'about:blank'], { stdio: 'ignore' })
let failed = 0
const check = (ok, what) => { console.log(ok ? 'PASS' : 'FAIL', what); if (!ok) failed++ }
try {
  await sleep(2500)
  const tabs = await (await fetch('http://127.0.0.1:9343/json')).json()
  const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl)
  await new Promise((r) => ws.on('open', r))
  let n = 0
  const pending = new Map()
  ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.id) pending.get(m.id)?.(m.result ?? m) })
  const cdp = (method, params = {}) => new Promise((r) => { pending.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })) })
  const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true })).result.value
  await cdp('Page.enable')
  // Count sockets, and let the test swallow pings.
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__sockets = 0; window.__swallow = false
    const Real = WebSocket
    window.WebSocket = class extends Real { constructor(...a) { super(...a); window.__sockets++ }
      send(d) { if (window.__swallow && String(d).includes('"ping"')) return; super.send(d) } }` })
  await cdp('Page.navigate', { url: URL_ })
  await sleep(5000)
  await ev(`document.querySelector('.ignition')?.click()`) // the socket opens on the first tap
  await sleep(4000)
  const probe = `document.dispatchEvent(new Event('visibilitychange'))`
  const before = await ev('window.__sockets')
  check(before >= 1, `page opened a socket (${before})`)
  await ev(probe)
  await sleep(6500)
  check((await ev('window.__sockets')) === before, 'a probe with a pong keeps the socket')
  await ev('window.__swallow = true')
  await ev(probe)
  await sleep(7000)
  const after = await ev('window.__sockets')
  check(after === before + 1, `a probe with no pong opens a new socket (${before} -> ${after})`)
} finally {
  chrome.kill()
}
console.log(failed ? `FAIL ${failed}` : 'PASS all')
process.exit(failed ? 1 : 0)
