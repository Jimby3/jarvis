/**
 * JARVIS local bridge.
 *
 * The browser is the face and the voice. Hermes Agent is the brain: each
 * question goes to its API server, and the reply streams back over a WebSocket.
 * The HUD tools (panels, blades, interface controls) are served to Hermes as
 * MCP servers on a second loopback port.
 *
 *   node bridge/server.mjs
 */


import { WebSocketServer } from 'ws'
import { displayServer } from './panels.mjs'
import { uiServer } from './ui.mjs'
import { homedir, tmpdir } from 'node:os'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { openRemote, proxyError, vetTarget, PROXY_UA } from './net.mjs'
import { probeUrl, renderPage } from './page.mjs'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const PORT = Number(process.env.JARVIS_BRIDGE_PORT ?? 8787)

/**
 * A crash here takes the whole assistant down mid-sentence, and most of what
 * can reject is out of our hands — a socket dying under a write, an upstream
 * fetch aborting. Log it and keep serving; the turn that failed will surface
 * its own error to the browser.
 */
process.on('unhandledRejection', (err) => {
  console.error('[jarvis] unhandled rejection:', err)
})

/**
 * Who is allowed to talk to this bridge.
 *
 * A WebSocket handshake is not subject to the same-origin policy: the browser
 * sends it on behalf of whatever page asked, no preflight stands in the way,
 * and the page reads every byte that comes back. Without a check here, any tab
 * the user happens to have open could open a socket to ws://localhost:8787,
 * drive the agent with every MCP server on this machine, and read back every
 * token and panel. The Origin header is the only thing that separates our own
 * dev server from someone else's page, so it is checked explicitly.
 *
 * A missing Origin means a non-browser client — curl, a script, a native app.
 * That is also exactly what local malware looks like, so it is refused on the
 * socket unless JARVIS_ALLOW_NO_ORIGIN=1 says otherwise.
 */
const EXTRA_ORIGINS = new Set(
  (process.env.JARVIS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),
)
const ALLOW_NO_ORIGIN = process.env.JARVIS_ALLOW_NO_ORIGIN === '1'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Vite takes the next free port when 5173 is busy and `vite preview` starts at
 * 4173, so the dev ranges are allowed rather than two exact numbers. Anything
 * else — including localhost on a port some other app is serving — has to be
 * named in JARVIS_ALLOWED_ORIGINS.
 */
const isDevPort = (port) =>
  (port >= 5173 && port <= 5199) || (port >= 4173 && port <= 4199)

function originAllowed(origin) {
  if (!origin) return ALLOW_NO_ORIGIN
  if (EXTRA_ORIGINS.has(origin.replace(/\/+$/, ''))) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  if (!LOCAL_HOSTS.has(url.hostname)) return false
  return isDevPort(Number(url.port))
}


/**
 * Who may use the page. `tailscale serve` sets this header from the caller's
 * Tailscale login, and other accounts are on the tailnet, so the login is
 * checked on every request and on the socket handshake.
 */
const ALLOWED_LOGIN = process.env.JARVIS_ALLOWED_LOGIN ?? 'jimever333@gmail.com'
const loginAllowed = (req) => req.headers['tailscale-user-login'] === ALLOWED_LOGIN

// Hermes Agent API server. The key stays in ~/.hermes/.env.
const HERMES_URL = process.env.HERMES_URL ?? 'http://127.0.0.1:8642'
const HERMES_KEY =
  process.env.API_SERVER_KEY ??
  readFileSync(join(homedir(), '.hermes/.env'), 'utf8').match(/^API_SERVER_KEY=(.*)$/m)?.[1].trim()
const MODEL = process.env.JARVIS_MODEL ?? 'haiku'
const PROVIDER = process.env.JARVIS_PROVIDER ?? 'claude-subscription-directsdk-experimental'
const CONVERSATION = process.env.JARVIS_CONVERSATION ?? 'jarvis-hud'

// Local speech: Kokoro speaks, and jarvis-web holds the Faster-Whisper model.
const KOKORO_URL = process.env.KOKORO_URL ?? 'http://127.0.0.1:8880/v1/audio/speech'
const VOICE = process.env.JARVIS_VOICE ?? 'bm_daniel'
const STT_URL = process.env.JARVIS_STT_URL ?? 'http://127.0.0.1:8790/stt'

// Hermes reaches the HUD tools here. This port is never published.
const MCP_PORT = Number(process.env.JARVIS_MCP_PORT ?? 8788)

// The persona is Hermes's own (SOUL.md). This adds only what the HUD needs.
const HUD_NOTE = `This is a voice call through the JARVIS heads-up display. Your
reply is spoken aloud: one to three plain sentences, no lists, no markdown.

The blades — the ONLY surface:
- Everything you show goes on a blade. There is nowhere else. \`blade\` opens
  one; \`display\` composes your own markup into one.
- Anything visual the user asked for goes here: an image, an article to read, a
  video, a page to study, a screenshot you took, a list, a figure. If they asked
  to see it, open it.
- Blades stack, newest in front, and they can be pulled forward, dragged,
  resized, scrolled or thrown full screen — by hand or by mouse. So a second
  blade does not destroy the first, and a long article is meant to be read in
  place rather than summarised away.
- A browser tab is NOT a way of showing something. If you used the browser to
  reach a page, bring it back: open it as a blade, or take a screenshot and put
  that on a blade. The user is looking at this interface, not at Chrome.
- Use \`probe_url\` when you are not certain what a URL is. Never decide from the
  file extension: image CDNs serve pictures from URLs with no extension, and a
  link that looks like a video is usually a page about one. Guessing wrong puts
  a blank rectangle on screen while you describe something that is not there.
- An article opens in reading mode by default, which works even on sites that
  refuse to be embedded. Choose the live page when the layout carries the
  meaning — a dashboard, a chart, a profile, a table.
- A picture file on this server opens by its absolute path, with no probe:
  \`blade\` kind \`image\` with the path as \`url\`, or kind \`gallery\` with the
  paths in \`images\`. PNG, JPG, WEBP, GIF and SVG files work. \`probe_url\` is
  for web addresses only. Its "blocked host" for a local address says nothing
  about the blade.
- Never read a blade aloud. Say what it means and let them look.

The interface itself:
- The interface is yours as well. \`ui_theme\` retints it, \`ui_reactor\` reshapes
  the core, \`ui_orbit\` hangs your own images around it, \`ui_chrome\` hides the
  furniture, \`ui_effect\` fires one flourish, \`ui_screen\` clears it down,
  \`ui_reset\` puts everything back.
- Change it when the change carries meaning and the meaning arrives faster than
  speech: red before you report the failure, the chrome stripped so one image
  fills the frame, the reactor slowed while you wait on something. Never
  decorate, and never change more than one thing at a time.
- Only orbit images you made or captured yourself, and take them down when the
  subject moves on.
- Put it back. A colour that outlives the moment that earned it is a fault.
- Never mention that you have done any of it. They are looking at the screen.`

const DIST = resolvePath(import.meta.dirname, '../dist')
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.mp3': 'audio/mpeg',
}


/**
 * Where /file is permitted to read from, and how big a read may get.
 *
 * The roots are realpath'd once at boot so the containment check below compares
 * like with like — on macOS os.tmpdir() is a symlink into /private/var, and a
 * string prefix test against the unresolved form would reject every screenshot.
 */
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  // An SVG is a scriptable document, and this endpoint serves it from the
  // bridge's own origin — the one origin allowed to open the agent socket. So
  // /file sends every file sandboxed: an SVG draws but cannot run.
  '.svg': 'image/svg+xml',
}

const MAX_FILE_BYTES = 25 * 1024 * 1024

const FILE_ROOTS = [
  homedir(),
  // Both temp directories, because on macOS os.tmpdir() is the per-user
  // $TMPDIR under /var/folders while half the tools that take a screenshot
  // still write it to /tmp. Dropping one of them loses real panels.
  tmpdir(),
  '/tmp',
  ...(process.env.JARVIS_FILE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
].map((root) => {
  try {
    return realpathSync(root)
  } catch {
    return resolvePath(root)
  }
})

/** True when `real` sits inside one of the roots, after both are resolved. */
const withinRoots = (real) =>
  FILE_ROOTS.some((root) => {
    const rel = relative(root, real)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })

// ---------------------------------------------------------------------------

/**
 * Remote media, fetched by the bridge instead of by the page.
 *
 * JARVIS used to refuse to show anything he found on the web, and the refusal
 * was not squeamishness — a bare <img src="https://some-cdn/..."> in a panel
 * genuinely did not work. Three reasons, and all three are fixed by moving the
 * fetch to this side of the wire:
 *
 *   1. Hotlink blocking. News sites and image CDNs check Referer and User-Agent
 *      and hand a browser-that-isn't-their-page a 403 or a placeholder. That is
 *      why thumbnails rendered as empty rectangles. A server-side fetch that
 *      looks like an ordinary browser and sends no referrer gets the bytes.
 *   2. Privacy. Panel HTML is authored by a model that has just been reading
 *      untrusted web pages, so a remote URL in it is a prompt-injection beacon:
 *      load it directly and the user's IP, and the fact they asked, go to a host
 *      the page chose. Proxying means the browser only ever talks to localhost
 *      and the page CSP can stay tight.
 *   3. One place to cap size, set timeouts and insist the bytes really are the
 *      media type they claim.
 *
 * The cost is that this process — unlike a browser tab — can reach the user's
 * LAN, their router's admin page, and cloud metadata endpoints. So everything
 * below is an SSRF gate first and a proxy second.
 */

const MAX_IMG_BYTES = 15 * 1024 * 1024
const MAX_MEDIA_BYTES = 200 * 1024 * 1024
const IMG_TIMEOUT_MS = 10_000
const MEDIA_TIMEOUT_MS = 30_000

// The SSRF gate and the guarded outbound clients now live in ./net.mjs, so the
// media proxy below and the page proxy share one implementation of the rules
// rather than two that can drift apart.

/**
 * The shared body of /img and /media.
 *
 * `kinds` is the list of content-type prefixes we are willing to hand back.
 * That check is load-bearing: without it this is an open proxy that will serve
 * an attacker's HTML from the bridge's own origin — the one origin allowed to
 * open the agent socket — which is the same reason IMAGE_TYPES has no .svg.
 */
async function proxyRemote(req, res, cors, { kinds, maxBytes, timeoutMs, ranged }) {
  const asked = new URL(req.url, 'http://x').searchParams.get('url') ?? ''
  const target = vetTarget(asked)

  const headers = {
    'user-agent': PROXY_UA,
    accept: ranged ? '*/*' : 'image/*,*/*;q=0.8',
    // Identity encoding so the byte cap counts the bytes we actually stream and
    // content-length means what it says. Media is already compressed anyway.
    'accept-encoding': 'identity',
  }
  // Range is the difference between a <video> that seeks and one Safari refuses
  // to play at all, so the browser's request is passed through verbatim.
  if (ranged && typeof req.headers.range === 'string') {
    headers.range = req.headers.range
  }

  const { res: upstream } = await openRemote(target, headers, timeoutMs)
  const status = upstream.statusCode ?? 0

  if (status !== 200 && status !== 206) {
    upstream.resume()
    throw proxyError(status === 404 ? 404 : 502, `upstream said ${status}`)
  }

  const type = String(upstream.headers['content-type'] ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (!kinds.some((kind) => type.startsWith(kind))) {
    upstream.resume()
    throw proxyError(415, `not ${kinds.join(' or ')} (got ${type || 'nothing'})`)
  }

  const declared = Number(upstream.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    upstream.resume()
    throw proxyError(413, 'too large')
  }

  const out = {
    ...cors,
    'content-type': type,
    'x-content-type-options': 'nosniff',
    // Thumbnails get looked at, panelled again, and re-rendered on every HUD
    // repaint; re-fetching from the CDN each time is slow and rude.
    'cache-control': 'private, max-age=600',
  }
  if (Number.isFinite(declared)) out['content-length'] = String(declared)
  if (ranged) {
    // Only claim range support when the origin actually demonstrated it — a
    // 206, or an explicit accept-ranges of its own. Plenty of hosts ignore the
    // Range header and hand back the whole file with a 200; advertising
    // accept-ranges on top of that tells the video element it may seek by
    // issuing byte requests that will never be honoured, and the scrub bar
    // then misbehaves in a way that looks like our bug rather than theirs.
    if (status === 206 || upstream.headers['accept-ranges'] === 'bytes') {
      out['accept-ranges'] = 'bytes'
    }
    if (upstream.headers['content-range']) {
      out['content-range'] = upstream.headers['content-range']
    }
  }
  res.writeHead(status, out)

  // Stream with a running cap. Buffering a 200 MB video into this process
  // would stall the token stream the voice is riding on, and trusting
  // content-length would let a host that lies about it eat the heap.
  let sent = 0
  upstream.on('data', (chunk) => {
    sent += chunk.length
    if (sent > maxBytes) {
      // Headers went out long ago, so a truncated body is the only way left to
      // say no. The player sees a short read; we see this line in the log.
      console.warn(`[jarvis] proxy cut ${target.href} at ${maxBytes} bytes`)
      upstream.destroy()
      res.destroy()
      return
    }
    if (!res.write(chunk)) {
      upstream.pause()
      res.once('drain', () => upstream.resume())
    }
  })
  upstream.on('end', () => res.end())
  upstream.on('error', () => res.destroy())
  req.on('close', () => upstream.destroy())
}

// ---------------------------------------------------------------------------

/**
 * CORS, reflected rather than wildcarded.
 *
 * `*` on this origin means any page on the internet can read whatever the
 * bridge serves, so the same allowlist that guards the socket picks the
 * header. A request carrying an Origin we don't know is refused outright —
 * but a request with no Origin at all is served, because an <img src> load
 * (which is how panels fetch screenshots) never sends one.
 */
function corsFor(req) {
  const origin = req.headers.origin
  const headers = { vary: 'origin' }
  if (origin) {
    headers['access-control-allow-origin'] = origin
    headers['access-control-allow-headers'] = 'content-type'
  }
  return headers
}

// One HTTP server for both the speech proxy and the WebSocket upgrade.
const http = await import('node:http')

const handleRequest = async (req, res) => {
  if (!loginAllowed(req)) {
    res.writeHead(403)
    return res.end('forbidden')
  }
  const origin = req.headers.origin
  if (origin && !originAllowed(origin)) {
    console.warn(`[jarvis] refused http request from origin ${origin}`)
    res.writeHead(403, { vary: 'origin' })
    return res.end('forbidden')
  }
  const cors = corsFor(req)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors)
    return res.end()
  }

  if (req.method === 'GET' && req.url === '/health') {
    // The browser reads this once at boot. Both speech paths are local.
    res.writeHead(200, { ...cors, 'content-type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, tts: true, stt: true }))
  }

  // Serve local image files to the page. Screenshots and generated art land on
  // disk as absolute paths, and a page served over http can't read file:// —
  // so the bridge, which can, hands them over.
  if (req.method === 'GET' && req.url?.startsWith('/file?')) {
    const asked = new URL(req.url, 'http://x').searchParams.get('path') ?? ''
    // Resolve symlinks BEFORE judging anything. A name ending in .png can be a
    // link pointing at /etc/hosts, and checking the suffix the caller supplied
    // would wave that straight through — which is exactly how this endpoint
    // used to serve the contents of arbitrary system files.
    let real = null
    try {
      if (isAbsolute(asked)) real = await realpath(asked)
    } catch {
      real = null
    }
    const dot = real ? real.lastIndexOf('.') : -1
    const ext = dot === -1 ? '' : real.slice(dot).toLowerCase()
    // Images only, absolute paths only, and only under roots we expect things
    // to be written to. This endpoint exists to show pictures, not to be a
    // general file read for whatever the model — or another page — asks for.
    if (!real || !Object.hasOwn(IMAGE_TYPES, ext) || !withinRoots(real)) {
      res.writeHead(400, cors)
      return res.end('images only')
    }
    try {
      const info = await stat(real)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        res.writeHead(413, cors)
        return res.end('too large')
      }
      // Asynchronous because this process is also pumping the agent's token
      // stream; a synchronous read of a large screenshot stalls the voice.
      const body = await readFile(real)
      res.writeHead(200, {
        ...cors,
        'content-type': IMAGE_TYPES[ext],
        'x-content-type-options': 'nosniff',
        'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      })
      return res.end(body)
    } catch {
      res.writeHead(404, cors)
      return res.end('not found')
    }
  }

  // Remote images, fetched here so the page never talks to the wider web. The
  // renderer rewrites every http(s) <img src> in a panel to this endpoint.
  if (req.method === 'GET' && req.url?.startsWith('/img?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['image/'],
        maxBytes: MAX_IMG_BYTES,
        timeoutMs: IMG_TIMEOUT_MS,
        ranged: false,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // The same, for video and audio. Separate from /img because the limits and
  // the Range handling are genuinely different, not because the code is.
  if (req.method === 'GET' && req.url?.startsWith('/media?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['video/', 'audio/'],
        maxBytes: MAX_MEDIA_BYTES,
        timeoutMs: MEDIA_TIMEOUT_MS,
        ranged: true,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // A whole web page, fetched here and served from this origin so it can be
  // framed. The publisher's X-Frame-Options and CORS rules are enforced against
  // the browser, and from the browser's point of view this document is ours —
  // so an article that refuses to be embedded anywhere still opens on the
  // display. See page.mjs for what each mode does to the markup.
  //
  // No Origin header arrives on an iframe navigation, so this rides the same
  // path as an <img> load through the check at the top of this handler.
  if (req.method === 'GET' && req.url?.startsWith('/page?')) {
    const asked = new URL(req.url, 'http://x')
    const target = asked.searchParams.get('url') ?? ''
    const mode = asked.searchParams.get('mode') === 'live' ? 'live' : 'reader'
    try {
      const page = await renderPage(target, mode, `http://localhost:${PORT}`)
      res.writeHead(200, { ...cors, ...page.headers })
      return res.end(page.body)
    } catch (err) {
      // Rendered as a page rather than returned as a status, because this lands
      // inside an iframe: a bare 502 body is a blank rectangle on the display,
      // which reads as the interface being broken rather than as the article
      // being unavailable.
      res.writeHead(err.status ?? 502, {
        ...cors,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      })
      return res.end(
        `<!doctype html><meta charset="utf-8"><style>
           body{margin:0;padding:26px;background:transparent;color:#7fb6bf;
                font:400 13px/1.6 ui-monospace,monospace}
           b{color:#cfe9ee;font-weight:500;display:block;margin-bottom:6px}
         </style><b>This page could not be opened.</b>${
           String(err?.message ?? 'unknown error').replace(/[<&]/g, '')
         }`,
      )
    }
  }

  if (req.method === 'POST' && req.url === '/tts') {
    // A spoken line is a few hundred bytes. Anything approaching this is not a
    // sentence, and buffering it unbounded would let one request eat the heap.
    let body = ''
    let overflowed = false
    for await (const chunk of req) {
      body += chunk
      if (body.length > 64 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(400, cors)
      return res.end('body too large')
    }
    // Inside a try: this handler is async with nothing catching its rejection,
    // so a malformed body used to take the entire bridge down with it.
    let text
    try {
      ;({ text } = JSON.parse(body || '{}'))
    } catch {
      res.writeHead(400, cors)
      return res.end('bad json')
    }
    if (!text) {
      res.writeHead(400, cors)
      return res.end('no text')
    }
    try {
      const upstream = await fetch(KOKORO_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'kokoro',
          voice: VOICE,
          // Markdown is not speech.
          input: text.replace(/[*`#]/g, ''),
          response_format: 'mp3',
        }),
      })
      if (!upstream.ok) {
        res.writeHead(upstream.status, cors)
        return res.end(await upstream.text())
      }

      // Pipe it through rather than buffering. Waiting for the whole file here
      // would throw away everything the streaming endpoint just bought us.
      res.writeHead(200, {
        ...cors,
        'content-type': 'audio/mpeg',
        'cache-control': 'no-cache',
      })
      for await (const chunk of upstream.body) res.write(Buffer.from(chunk))
      return res.end()
    } catch (err) {
      res.writeHead(502, cors)
      return res.end(String(err?.message ?? err))
    }
  }

  // Speech to text. The browser captures one spoken segment as a compressed
  // audio blob and posts the raw bytes here; the bridge hands them to
  // ElevenLabs Scribe and returns the transcript. This is what replaced the
  // browser's own SpeechRecognition — that API dies silently under always-on
  // use, and a server-side transcriber cannot. Detecting that the user is
  // speaking at all is done locally with voice-activity detection, which never
  // touches this endpoint; this is only for the words.
  if (req.method === 'POST' && req.url === '/stt') {
    const type = req.headers['content-type'] || 'audio/webm'
    const chunks = []
    let size = 0
    let overflowed = false
    // A few seconds of Opus is well under a megabyte; 25 MB is a generous
    // ceiling that still refuses a runaway stream before it eats the heap.
    for await (const chunk of req) {
      chunks.push(chunk)
      size += chunk.length
      if (size > 25 * 1024 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(413, cors)
      return res.end('audio too large')
    }
    // Silence, or a click. Nothing to transcribe, and calling out to the API
    // for it would only add latency to a non-answer.
    if (size < 1200) {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text: '' }))
    }

    try {
      const upstream = await fetch(STT_URL, {
        method: 'POST',
        // jarvis-web makes the same login check. This request passed it above.
        headers: { 'content-type': type, 'tailscale-user-login': ALLOWED_LOGIN },
        body: Buffer.concat(chunks),
      })
      if (!upstream.ok) {
        res.writeHead(upstream.status, cors)
        return res.end(await upstream.text())
      }
      const data = await upstream.json()
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      // Whisper writes these for noise with no speech in it.
      const text = (data.text ?? '').trim()
      const noise = /^(you|thanks for watching)[.!]?$/i.test(text)
      return res.end(JSON.stringify({ text: noise ? '' : text }))
    } catch (err) {
      res.writeHead(502, cors)
      return res.end(String(err?.message ?? err))
    }
  }

  // The built page, so the page and the bridge share one origin.
  if (req.method === 'GET') {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
      const file = resolvePath(DIST, '.' + (path === '/' ? '/index.html' : path))
      if (file.startsWith(DIST + '/')) {
        const body = await readFile(file)
        res.writeHead(200, {
          'content-type': STATIC_TYPES[extname(file)] ?? 'application/octet-stream',
        })
        return res.end(body)
      }
    } catch {
      // Not a file in dist: fall through to 404.
    }
  }

  res.writeHead(404, cors)
  res.end()
}

const server = http.createServer((req, res) => {
  // The handler is async, so anything it throws would otherwise become an
  // unhandled rejection and leave the browser waiting on a socket that is
  // never going to answer.
  handleRequest(req, res).catch((err) => {
    console.error('[jarvis] request failed:', err)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})

const wss = new WebSocketServer({
  server,
  // The handshake is the only place a page can be turned away, so it happens
  // here rather than after the socket is open. Rejections are logged loudly:
  // the likeliest cause is a dev server on an unexpected port, and a silent
  // 403 would look like the bridge simply isn't running.
  verifyClient: ({ origin, req }, done) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path !== '/' && path !== '/ws') {
      console.warn(`[jarvis] rejected websocket on path ${path}`)
      return done(false, 403, 'Forbidden')
    }
    if (!loginAllowed(req)) {
      console.warn('[jarvis] rejected websocket without the allowed Tailscale login')
      return done(false, 403, 'Forbidden')
    }
    if (!originAllowed(origin)) {
      console.warn(
        `[jarvis] rejected websocket from origin ${origin ?? '(none)'}` +
          ' — set JARVIS_ALLOWED_ORIGINS to permit it',
      )
      return done(false, 403, 'Forbidden')
    }
    done(true)
  },
})
server.listen(PORT, '127.0.0.1')

console.log(`[jarvis] bridge listening on 127.0.0.1:${PORT}`)
console.log(`[jarvis] brain Hermes at ${HERMES_URL} · model ${MODEL}`)
console.log(
  '[jarvis] accepting local dev origins' +
    (EXTRA_ORIGINS.size ? ` plus ${[...EXTRA_ORIGINS].join(', ')}` : '') +
    (ALLOW_NO_ORIGIN ? ' and clients that send no origin' : ''),
)

/**
 * The HUD tools, served to Hermes over MCP.
 *
 * Hermes is one process and may call a tool while any page is open, so a tool
 * call draws on every connected page. One MCP server and transport per
 * request: the SDK's stateless mode.
 */
const broadcast = (msg) => {
  const data = JSON.stringify(msg)
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(data)
  }
}

/** Blade id → the tool call that waits to hear what the page drew. */
const drawn = new Map()
const showBlade = (blade) =>
  new Promise((resolve) => {
    if (![...wss.clients].some((c) => c.readyState === c.OPEN)) {
      return resolve('Not shown: no HUD page is open.')
    }
    broadcast({ type: 'blade', blade })
    drawn.set(blade.id, resolve)
    setTimeout(() => {
      if (drawn.delete(blade.id)) resolve('Sent. The page did not confirm it within 6 seconds.')
    }, 6000)
  })

const HUD_SERVERS = {
  '/display': () => displayServer((panel) => broadcast({ type: 'panel', panel }), showBlade),
  '/ui': () => uiServer((op, args) => broadcast({ type: 'ui', op, args })),
}

http
  .createServer(async (req, res) => {
    const build = HUD_SERVERS[req.url]
    if (!build || req.method !== 'POST') {
      res.writeHead(build ? 405 : 404)
      return res.end()
    }
    try {
      const mcp = build().instance
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => {
        transport.close()
        mcp.close()
      })
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    } catch (err) {
      console.error('[jarvis] mcp request failed:', err)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  .listen(MCP_PORT, '127.0.0.1')
console.log(`[jarvis] HUD tools for Hermes on 127.0.0.1:${MCP_PORT}/display and /ui`)

// Output folder of the Hermes cron job `morning-brief`.
const BRIEF_DIR = join(homedir(), '.hermes/cron/output', process.env.JARVIS_BRIEF_JOB ?? '276f80468d52')

/** Today's brief as a blade, or null. Yesterday's news is not a brief. */
function briefBlade() {
  try {
    const name = readdirSync(BRIEF_DIR).sort().at(-1)
    // 'sv' formats the local date as YYYY-MM-DD, the prefix of the file name.
    if (!name?.startsWith(new Date().toLocaleDateString('sv'))) return null
    const text = readFileSync(join(BRIEF_DIR, name), 'utf8').split('## Response').pop().trim()
    // Model text goes in as text, never as markup.
    const safe = text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
    return {
      id: 'brief',
      title: 'Morning brief',
      kind: 'markup',
      // Line breaks, not <pre>: the blade strips inline styles and <pre> does not wrap.
      html: `<p>${safe.replace(/\n/g, '<br>')}</p>`,
      size: 'compact',
      hold: 'turn',
    }
  } catch {
    return null
  }
}

const TASK_DIR = join(homedir(), '.hermes/jarvis/tasks')
// Stopped tasks that were shown already, as id:stop time.
const told = new Set()

/** Tasks from scripts/delegate that stopped: [{ id, key, task, question, result }]. */
function stoppedTasks() {
  let ids = []
  try {
    ids = readdirSync(TASK_DIR)
  } catch {
    return []
  }
  return ids.flatMap((id) => {
    const read = (file) => {
      try {
        return readFileSync(join(TASK_DIR, id, file), 'utf8').trim()
      } catch {
        return ''
      }
    }
    let at
    try {
      at = statSync(join(TASK_DIR, id, 'done')).mtimeMs
    } catch {
      return [] // still runs
    }
    let result = ''
    try {
      result = String(JSON.parse(read('result.json')).result ?? '')
    } catch {}
    return [{ id, key: `${id}:${at}`, task: read('task'), question: read('question.md'), result }]
  })
}

/** A blade for each new stopped task. `all` also repeats the open questions. */
function taskBlades(all) {
  // Model text goes in as text, never as markup.
  const text = (s) =>
    s.slice(0, 600).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]).replace(/\n/g, '<br>')
  return stoppedTasks()
    .filter((t) => !told.has(t.key) || (all && t.question))
    .map((t) => {
      told.add(t.key)
      return {
        id: `task-${t.id}`,
        title: t.question ? `Question from task ${t.id}` : `Task ${t.id} done`,
        kind: 'markup',
        html: `<p>${text(t.task)}</p><p>${text(t.question || t.result)}</p>`,
        size: 'compact',
        hold: 'turn',
      }
    })
}

// A task that stops while the page is open shows within five seconds.
setInterval(() => {
  if (!wss.clients.size) return
  for (const blade of taskBlades(false)) {
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) client.send(JSON.stringify({ type: 'blade', blade }))
    }
  }
}, 5000)

wss.on('connection', (socket) => {
  console.log('[jarvis] client connected')

  const send = (msg) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg))
  }
  send({ type: 'ready', servers: ['hermes'] })
  const brief = briefBlade()
  if (brief) send({ type: 'blade', blade: brief })
  for (const blade of taskBlades(true)) send({ type: 'blade', blade })

  /** The turn in flight. A new question or an interrupt aborts it. */
  let turn = null
  // Run id of the command that waits for Jimmy's answer.
  let pending = null

  async function runTurn(text, id) {
    turn?.abort()
    const controller = (turn = new AbortController())
    pending = null
    // The page ignores frames that carry another question's id.
    const sendTurn = (msg) => send({ ...msg, ask: id })
    const said = []
    const waiting = stoppedTasks().filter((t) => t.question).map((t) => t.id)
    // Jarvis cannot see the blades, so each turn tells him which tasks wait.
    const taskNote = waiting.length
      ? `\n\nDelegated tasks that wait for sir's answer: ${waiting.join(', ')}. Tell him, and read each with the delegate_show tool.`
      : ''
    try {
      // Chat completions, not /v1/responses: only this route asks before a flagged command.
      const res = await fetch(`${HERMES_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${HERMES_KEY}`,
          // One session per day: Hermes keeps the history, and a new day reads the persona again.
          'x-hermes-session-id': `${CONVERSATION}-${new Date().toLocaleDateString('sv')}`,
        },
        body: JSON.stringify({
          model: MODEL,
          provider: PROVIDER,
          stream: true,
          messages: [
            { role: 'system', content: HUD_NOTE + taskNote },
            { role: 'user', content: text },
          ],
        }),
        signal: controller.signal,
      })
      if (!res.ok) throw new Error(`Hermes answered ${res.status}: ${await res.text()}`)

      const decoder = new TextDecoder()
      let buf = ''
      let event = ''
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop()
        for (const line of lines) {
          if (line.startsWith('event:')) event = line.slice(6).trim()
          if (!line.startsWith('data:')) continue
          const kind = event
          event = ''
          let ev
          try {
            ev = JSON.parse(line.slice(5))
          } catch {
            continue
          }
          if (process.env.JARVIS_DEBUG === '1') console.log('[hermes]', kind, line.slice(0, 300))
          if (kind === 'approval.request') {
            pending = ev.run_id
            sendTurn({ type: 'approval', command: ev.command, description: ev.description })
          } else if (kind === 'hermes.tool.progress') {
            // Drawing the HUD is not work to announce.
            if (ev.status === 'running' && !/jarvis/i.test(ev.tool ?? '')) {
              sendTurn({ type: 'tool', name: ev.tool })
            }
          } else if (!kind) {
            if (ev.error) throw new Error(ev.error.message ?? 'The turn failed.')
            // Hermes sends each message whole, not word by word.
            const part = (ev.choices?.[0]?.delta?.content ?? '').trim()
            if (part) {
              said.push(part)
              sendTurn({ type: 'text', delta: part + ' ' })
            }
          }
        }
      }
      sendTurn({ type: 'done', text: said.join(' ') })
    } catch (err) {
      if (controller.signal.aborted) return
      console.error('[jarvis] turn failed:', err)
      sendTurn({ type: 'error', message: String(err?.message ?? err) })
    } finally {
      if (turn === controller) turn = pending = null
    }
  }

  socket.on('message', (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (msg.type === 'ask' && typeof msg.text === 'string') {
      void runTurn(msg.text, typeof msg.id === 'string' ? msg.id : null)
    }
    if (msg.type === 'interrupt') turn?.abort()
    if (msg.type === 'shown' && drawn.has(msg.id)) {
      const failed = Array.isArray(msg.failed) ? msg.failed.map(String) : []
      const images = Number(msg.images) || 0
      drawn.get(msg.id)(
        failed.length
          ? `Shown, but ${failed.length} of ${images} images did not load: ${failed.join(', ')}`
          : `Shown${images ? `, ${images} of ${images} images loaded` : ''}.`,
      )
      drawn.delete(msg.id)
    }
    if (msg.type === 'approve' && pending) {
      // Anything but an explicit approval is a denial.
      const choice = msg.choice === 'once' ? 'once' : 'deny'
      const run = pending
      pending = null
      fetch(`${HERMES_URL}/v1/runs/${run}/approval`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${HERMES_KEY}` },
        body: JSON.stringify({ choice }),
      })
        .then((r) => r.ok || console.error('[jarvis] approval answered', r.status))
        .catch((err) => console.error('[jarvis] approval failed:', err))
    }
  })

  socket.on('close', () => {
    console.log('[jarvis] client disconnected')
    turn?.abort()
  })
})
