/**
 * Approval cards for Claude Code sessions outside the HUD (tmux, tasks).
 *
 * Each session runs a PermissionRequest hook of type http that posts to
 * 127.0.0.1:8788/hook/permission (see docs/APPROVALS.md). The request stays
 * open until sir taps the card. With no page open, or no answer in time, the
 * reply holds no decision, and the session shows its own dialog as usual.
 * The session's dialog stays up the whole time, so the terminal and the phone
 * still work. The first answer counts.
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { basename } from 'node:path'

// Under the hook's own 600 s timeout, so the session hears "no decision", not a failure.
const WAIT_MS = 9 * 60_000

/** What the card shows as the command. */
function describe(tool, input = {}) {
  if (tool === 'Bash') return (input.description ? `# ${input.description}\n` : '') + String(input.command)
  if (input.file_path) return `${tool} ${input.file_path}`
  return `${tool} ${JSON.stringify(input).slice(0, 500)}`
}

/** The last words in the session before it asked, from the end of its transcript. */
function lastSaid(path) {
  if (!path) return ''
  try {
    const fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const len = Math.min(size, 256 * 1024)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    closeSync(fd)
    const lines = buf.toString('utf8').split('\n').reverse()
    for (const line of lines) {
      let row
      try {
        row = JSON.parse(line)
      } catch {
        continue
      }
      // Its own words, or else sir's prompt.
      const content = row.message?.content
      if (row.type !== 'assistant' && row.type !== 'user') continue
      const text = (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : '').trim()
      if (text) return text.length > 600 ? '…' + text.slice(-600) : text
    }
  } catch {}
  return ''
}

/** Size of a file, or 0. */
function sizeOf(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** True when the transcript got a tool result after byte `from`: the call was answered elsewhere. */
function answeredSince(path, from) {
  try {
    const fd = openSync(path, 'r')
    const len = Math.min(fstatSync(fd).size - from, 1024 * 1024)
    if (len <= 0) return closeSync(fd), false
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, from)
    closeSync(fd)
    return buf.includes('"tool_result"')
  } catch {
    return false
  }
}

/** The tmux session name for a pane id like %3, or ''. */
function tmuxName(pane) {
  try {
    return execFileSync('tmux', ['display', '-p', '-t', pane, '#S'], { encoding: 'utf8', timeout: 2000 }).trim()
  } catch {
    return ''
  }
}

/**
 * @param {(msg: object) => void} broadcast Sends one frame to every page.
 * @param {() => boolean} anyPage True when a HUD page is open.
 */
export function createApprovals(broadcast, anyPage) {
  /** Card id → { settle, card } for the hook request that waits. */
  const waiting = new Map()

  async function hook(req, res) {
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 1e6) return res.writeHead(413).end()
    }
    let input
    try {
      input = JSON.parse(body)
    } catch {
      return res.writeHead(400).end()
    }
    const reply = (decision) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(decision ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } } : {}))
    }
    // Only sessions in tmux. LifeBot and task runs have no pane and keep their own flow.
    const pane = req.headers['x-tmux-pane']
    if (!anyPage() || !/^%\d+$/.test(pane ?? '')) return reply(null)

    const id = randomUUID().slice(0, 8)
    const where = tmuxName(pane) || basename(input.cwd ?? '') || 'session'
    const command = describe(input.tool_name, input.tool_input)
    console.log(`[jarvis] approval ${id} from ${where}: ${command.split('\n').pop().slice(0, 120)}`)

    const verdict = await new Promise((resolve) => {
      const settle = (v) => {
        if (!waiting.has(id)) return
        waiting.delete(id)
        clearTimeout(timer)
        clearInterval(watch)
        broadcast({ type: 'approval-done', id })
        resolve(v)
      }
      const timer = setTimeout(() => settle(null), WAIT_MS)
      // The session went on without us: answered in the terminal or on the phone.
      // It keeps the request open, so its transcript is the signal.
      const path = input.transcript_path
      const from = sizeOf(path)
      const watch = path && setInterval(() => answeredSince(path, from) && settle(null), 2000)
      res.on('close', () => settle(null))
      const card = { type: 'approval', id, command, from: `Claude Code · ${where}`, context: lastSaid(input.transcript_path) }
      waiting.set(id, { settle, card })
      broadcast(card)
    })
    console.log(`[jarvis] approval ${id} -> ${verdict ?? 'no answer'}`)
    if (res.writableEnded || res.destroyed) return
    if (verdict === 'allow') reply({ behavior: 'allow' })
    else if (verdict === 'deny') reply({ behavior: 'deny', message: 'Sir denied this from the Jarvis HUD.' })
    else reply(null)
  }

  return {
    hook,
    /** True when the id belonged to a waiting Claude Code session. */
    answer(id, choice) {
      const w = waiting.get(id)
      w?.settle(choice === 'once' ? 'allow' : 'deny')
      return Boolean(w)
    },
    /** The open cards, for a page that just connected. */
    cards: () => [...waiting.values()].map((w) => w.card),
  }
}
