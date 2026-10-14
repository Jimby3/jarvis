// Hold-to-talk self-check: press just after speech starts; the question must keep its first word.
//   node scripts/test-hold.mjs
// Same rig as test-voice.mjs: a Kokoro clip as a fake mic into the live HUD, in headless Chromium.
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import WebSocket from 'ws'

const URL_ = process.env.JARVIS_URL ?? 'https://home-server.tail7ea870.ts.net/'
const dir = `${homedir()}/shots/holdtest`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ff = (...a) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...a])

mkdirSync(dir, { recursive: true })
const res = await fetch('http://127.0.0.1:8880/v1/audio/speech', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'kokoro', input: 'Paris is the capital of which country?', voice: 'am_michael', response_format: 'wav' }),
})
if (!res.ok) throw new Error(`kokoro ${res.status}`)
writeFileSync(`${dir}/q.raw.wav`, Buffer.from(await res.arrayBuffer()))
ff('-i', `${dir}/q.raw.wav`, '-ar', '48000', '-ac', '1', `${dir}/q.wav`)
ff('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '20', `${dir}/s20.wav`)
ff('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '15', `${dir}/s15.wav`)
writeFileSync(`${dir}/l.txt`, ['s20', 'q', 's15'].map((p) => `file '${dir}/${p}.wav'`).join('\n'))
ff('-f', 'concat', '-safe', '0', '-i', `${dir}/l.txt`, '-c:a', 'pcm_s16le', `${dir}/scene.wav`)

const chrome = spawn('/snap/bin/chromium', [
  '--headless=new', '--no-sandbox', '--remote-debugging-port=9339',
  '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${dir}/scene.wav%noloop`, '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${dir}/profile`, 'about:blank',
], { stdio: 'ignore' })

let ok = false
try {
  await sleep(2500)
  const tabs = await (await fetch('http://127.0.0.1:9339/json')).json()
  const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl)
  await new Promise((r) => ws.on('open', r))
  let n = 0
  const pending = new Map()
  ws.on('message', (raw) => {
    const m = JSON.parse(raw)
    if (m.id) pending.get(m.id)?.(m.result ?? m)
  })
  const cdp = (method, params = {}) =>
    new Promise((r) => { pending.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })) })
  const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true })).result.value

  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await cdp('Page.enable')
  // Silero's start (~250 ms into speech) is the press moment: a late thumb.
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `const i = console.info; console.info = (...a) => { if (String(a[0]).startsWith('[vad] start')) window.__vadStart = 1; i(...a) }` })
  await cdp('Page.navigate', { url: URL_ })
  await sleep(3000)
  await ev(`localStorage.setItem('jarvis.handsfree', 'off'); localStorage.setItem('jarvis.stt', 'server'); location.reload()`)
  await sleep(4000)
  await ev(`document.querySelector('.ignition')?.click()`)
  await ev(`(() => { const t = setInterval(() => {
    if (!window.__vadStart) return
    clearInterval(t)
    const b = document.querySelector('.hold')
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    setTimeout(() => b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })), 2500)
  }, 20) })()`)
  await sleep(35000)
  const ask = ((await ev('window.__turns')) ?? []).find((e) => e.ev === 'ask')?.text ?? ''
  ok = /^paris/i.test(ask)
  console.log(ok ? 'PASS' : 'FAIL', `hold keeps the first word <- ${JSON.stringify(ask)}`)
} finally {
  chrome.kill()
}
process.exit(ok ? 0 : 1)
