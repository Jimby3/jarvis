// Phone-size screenshots of the live page through headless Chromium.
//   node scripts/shot.mjs [question]   -> ~/shots/live-*.png
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import WebSocket from 'ws'

const URL_ = process.env.JARVIS_URL ?? 'https://home-server.tail7ea870.ts.net/'
const question = process.argv[2] ?? 'Show the disk usage of this server.'
const out = `${homedir()}/shots`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const chrome = spawn('/snap/bin/chromium', [
  '--headless=new', '--no-sandbox', '--remote-debugging-port=9333',
  '--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--hide-scrollbars',
  '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${out}/silence.wav`, '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${out}/profile`,
  'about:blank',
], { stdio: 'ignore' })

try {
  await sleep(2500)
  const tabs = await (await fetch('http://127.0.0.1:9333/json')).json()
  const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl)
  await new Promise((r) => ws.on('open', r))
  let n = 0
  const pending = new Map()
  const logs = []
  ws.on('message', (raw) => {
    const m = JSON.parse(raw)
    if (m.id) pending.get(m.id)?.(m.result ?? m)
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))
      logs.push(m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 300))
    if (m.method === 'Runtime.exceptionThrown') logs.push('EXC ' + m.params.exceptionDetails.text)
  })
  const cdp = (method, params = {}) =>
    new Promise((r) => { pending.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })) })
  const shot = async (name) => {
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
    writeFileSync(`${out}/${name}.png`, Buffer.from(data, 'base64'))
  }
  const tap = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased'])
      await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }

  await cdp('Runtime.enable')
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await cdp('Page.navigate', { url: URL_ })
  await sleep(4000)
  await tap(195, 422) // power on
  await sleep(13000) // boot sequence
  await shot('live-1-idle')
  await cdp('Runtime.evaluate', { expression: `document.querySelector('.ask input')?.focus()` })
  await cdp('Input.insertText', { text: question })
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' })
  await sleep(6000)
  await shot('live-2-working')
  await sleep(16000)
  await shot('live-3-answer')
  const { result } = await cdp('Runtime.evaluate', {
    expression: `JSON.stringify({ask: !!document.querySelector('.ask'), log: document.querySelector('.log')?.innerText, blades: document.querySelectorAll('.bl').length, error: document.querySelector('.error')?.innerText, tts: window.__tts})`,
  })
  console.log(result.value)
  console.log(logs.slice(0, 12).join('\n'))
} finally {
  chrome.kill()
}
