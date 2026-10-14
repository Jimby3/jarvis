// Voice self-check: fixed spoken clips as a fake mic into the live HUD, in headless Chromium.
//   node scripts/test-voice.mjs
// Clips come from Kokoro (127.0.0.1:8880) and are cached in ~/shots/voicetest/.
// Runs as a phone (coarse pointer). Asserts on the page's turn timeline (src/lib/timeline.ts):
// what was asked, room speech dropped, and the only interrupt is the spoken "Stop".
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import WebSocket from 'ws'

const URL_ = process.env.JARVIS_URL ?? 'https://home-server.tail7ea870.ts.net/'
const dir = `${homedir()}/shots/voicetest`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// The scenario: [seconds of silence | text to speak]. The mic opens at power-on; boot takes ~13 s.
const SCENE = [
  25,
  'Jarvis, what is two plus two?',
  30, // his answer, then the follow-up window is open
  'What is the capital of', 1.3, 'France?', // a pause after "of" must not split the question
  45, // past the follow-up window: back to the wake word
  'Jarvis, what is the tallest', 1.3, 'mountain on Mars?', // the wake fires on the first half: still one question
  25,
  'Tell me about the moon in three sentences.',
  6,
  "She's being crazy today, honestly.", // room speech while he talks: dropped
  6, // long enough for its transcript to land before "Stop" starts
  'Stop.', // stops him, asks nothing
  30,
]
const EXPECT = [/(two|2) plus (two|2)/i, /capital of france/i, /tallest mountain on mars/i, /moon/i]

mkdirSync(dir, { recursive: true })
const parts = []
for (const [i, step] of SCENE.entries()) {
  const out = `${dir}/part${i}.wav`
  if (typeof step === 'number') {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', String(step), out])
  } else {
    const res = await fetch('http://127.0.0.1:8880/v1/audio/speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'kokoro', input: step, voice: 'am_michael', response_format: 'wav' }),
    })
    if (!res.ok) throw new Error(`kokoro ${res.status}`)
    writeFileSync(`${out}.raw.wav`, Buffer.from(await res.arrayBuffer()))
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', `${out}.raw.wav`, '-ar', '48000', '-ac', '1', out])
  }
  parts.push(out)
}
const scene = `${dir}/scene.wav`
writeFileSync(`${dir}/list.txt`, parts.map((p) => `file '${p}'`).join('\n'))
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', `${dir}/list.txt`, '-c:a', 'pcm_s16le', scene])
const total = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', scene]))

const chrome = spawn('/snap/bin/chromium', [
  '--headless=new', '--no-sandbox', '--remote-debugging-port=9335',
  '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${scene}%noloop`, '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${dir}/profile`, 'about:blank',
], { stdio: 'ignore' })

let failed = 0
const check = (ok, what) => {
  console.log(ok ? 'PASS' : 'FAIL', what)
  if (!ok) failed++
}

try {
  await sleep(2500)
  const tabs = await (await fetch('http://127.0.0.1:9335/json')).json()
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
  await cdp('Page.navigate', { url: URL_ })
  await sleep(3000)
  // Hands-free, server STT: the wake word starts the first turn, the follow-up window the second.
  await ev(`localStorage.setItem('jarvis.handsfree', 'on'); localStorage.setItem('jarvis.stt', 'server'); location.reload()`)
  await sleep(4000)
  await ev(`document.querySelector('.ignition')?.click()`) // power on: opens the mic, starts the scene
  const t0 = Date.now()
  for (;;) {
    await sleep(500)
    if (await ev(`!!document.querySelector('.hold')`)) break
    if (Date.now() - t0 > 20000) throw new Error('boot did not finish in 20 s: ' + (await ev('document.body.innerText.slice(0, 300)')))
  }
  check(Date.now() - t0 < SCENE[0] * 1000 - 2000, `boot done before the first clip (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  await sleep(total * 1000 - (Date.now() - t0) + 2000)

  const turns = (await ev('window.__turns')) ?? []
  for (const e of turns) console.log(`  ${e.id} +${String(e.ms).padStart(6)} ms  ${e.ev}${e.text ? `  ${e.text}` : ''}`)
  const asks = turns.filter((e) => e.ev === 'ask').map((e) => e.text)
  check(asks.length === EXPECT.length, `${EXPECT.length} questions asked (got ${asks.length})`)
  EXPECT.forEach((re, i) => check(re.test(asks[i] ?? ''), `question ${i + 1} ${re} <- ${JSON.stringify(asks[i])}`))
  check(await ev(`matchMedia('(pointer: coarse)').matches`), 'runs as a phone (coarse pointer)')
  check(turns.some((e) => e.ev === 'drop' && /room speech/.test(e.text)), 'room speech dropped')
  const cuts = turns.filter((e) => e.ev === 'interrupt' && e.text !== 'continuation').map((e) => e.text)
  check(cuts.length === 1 && cuts[0] === 'stop word', `one interrupt, by "Stop" (got ${JSON.stringify(cuts)})`)
  for (const id of new Set(turns.filter((e) => e.ev === 'ask').map((e) => e.id))) {
    const at = (name) => turns.find((e) => e.id === id && e.ev === name)?.at
    const end = turns.filter((e) => e.id === id && e.ev === 'vad-end').at(-1)?.at
    const ms = (a, b) => (a && b ? `${b - a} ms` : '-')
    console.log(`  latency ${id}: speech end -> ask ${ms(end, at('ask'))}, ask -> first token ${ms(at('ask'), at('first-token'))}, ask -> first audio ${ms(at('ask'), at('audio'))}`)
  }
} finally {
  chrome.kill()
}
console.log(failed ? `FAIL ${failed}` : 'PASS all')
process.exit(failed ? 1 : 0)
