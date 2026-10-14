/**
 * The brain: one Claude Agent SDK session for every page.
 *
 * One session, not one per socket: the phone drops its socket often, and the
 * conversation must survive that. A new day starts a new session.
 */
import { query } from '@anthropic-ai/claude-agent-sdk'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MODEL = process.env.JARVIS_MODEL ?? 'haiku'
const NODE_BIN = '/home/jimby/.nvm/versions/node/v24.14.1/bin'
const PATH = `${NODE_BIN}:/usr/local/bin:/usr/bin:/bin`
// A card with no answer is a denial.
const APPROVAL_MS = 60_000
// How long a new question waits for an interrupted turn to end.
const SETTLE_CAP_MS = 400

/** The JARVIS_* keys. They stay in ~/.hermes/.env. */
function secrets() {
  const out = {}
  for (const m of readFileSync(join(homedir(), '.hermes/.env'), 'utf8').matchAll(/^(JARVIS_\w+)=(.*)$/gm)) {
    out[m[1]] = m[2].trim()
  }
  return out
}

function remoteServers() {
  const s = secrets()
  return {
    trek: { type: 'http', url: 'http://localhost:3002/mcp', headers: { Authorization: s.JARVIS_TREK_AUTH } },
    gmail: {
      type: 'stdio',
      command: `${NODE_BIN}/npx`,
      args: ['tsx', '/home/jimby/ops/gmail-mcp/src/server.ts'],
      env: { PATH },
    },
    alpaca: {
      type: 'stdio',
      command: '/home/jimby/.local/bin/uvx',
      args: ['alpaca-mcp-server'],
      env: {
        ALPACA_API_KEY: s.JARVIS_ALPACA_API_KEY,
        ALPACA_SECRET_KEY: s.JARVIS_ALPACA_SECRET_KEY,
        ALPACA_PAPER_TRADE: 'True',
      },
    },
    mealie: {
      type: 'stdio',
      command: `${NODE_BIN}/npx`,
      args: ['-y', 'mealie-mcp-server'],
      env: { PATH, MEALIE_BASE_URL: s.JARVIS_MEALIE_BASE_URL, MEALIE_API_KEY: s.JARVIS_MEALIE_API_KEY },
    },
  }
}

// Read and draft only. No send, no trash, no label changes.
const GMAIL = new Set([
  'list_accounts', 'list_emails', 'search_emails', 'read_email',
  'get_thread', 'get_labels', 'draft_email', 'draft_reply',
])
const TREK_BLOCKED = /^(delete_|bulk_delete_|dissolve_|leave_trip$|remove_trip_member$)/

// Bash commands that only read. Everything else waits for the approval card.
const READ_BIN = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'wc', 'df', 'du', 'free', 'uptime', 'date', 'ps', 'stat',
  'file', 'journalctl', 'sort', 'uniq', 'cut', 'tr', 'echo', 'id', 'whoami', 'hostname', 'ss', 'which',
  'jq', 'nproc', 'lscpu', 'lsblk', 'tree', 'sensors',
])
const READ_SUB = {
  systemctl: ['status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-timers', 'show', 'cat'],
  docker: ['ps', 'logs', 'inspect', 'images', 'stats', 'top', 'port'],
  git: ['status', 'log', 'diff', 'show', 'branch'],
  tailscale: ['status'],
  ip: ['addr', 'route', 'a', 'r'],
}

function bashOnlyReads(command) {
  // Redirects to /dev/null and stderr merges change nothing.
  const cmd = command.replace(/2>&1|2>\/dev\/null/g, '')
  if (/[<>`\n]|\$\(/.test(cmd)) return false
  return cmd.split(/\|\||&&|[|;&]/).every((part) => {
    const [bin, ...rest] = part.trim().split(/\s+/)
    return READ_BIN.has(bin) || READ_SUB[bin]?.includes(rest.find((w) => !w.startsWith('-')))
  })
}

/** 'allow', 'deny', or 'ask' (the approval card). */
function decide(name, input) {
  const [, server, tool] = name.match(/^mcp__(.+?)__(.+)$/) ?? []
  if (server === 'jarvis' || server === 'jarvis_ui') return 'allow'
  if (server === 'gmail') return GMAIL.has(tool) ? 'allow' : 'deny'
  if (server === 'alpaca') return tool.startsWith('get_') ? 'allow' : 'deny'
  if (server === 'trek') return TREK_BLOCKED.test(tool) ? 'deny' : 'allow'
  if (server === 'mealie') return tool.includes('delete') ? 'deny' : 'allow'
  // A server this file did not start, such as a claude.ai connector.
  if (server) return 'deny'
  if (name === 'Bash') return bashOnlyReads(String(input?.command ?? '')) ? 'allow' : 'ask'
  if (['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'ToolSearch'].includes(name)) return 'allow'
  return 'ask'
}

/**
 * @param {object} hud  The in-process HUD servers: { jarvis, jarvis_ui }.
 * @param {string} note What the HUD needs, added to the persona.
 * @param {(msg: object) => void} emit Sends one frame to every page.
 */
export function createBrain(hud, note, emit) {
  let session = null
  let day = ''
  let deliver = null
  let inbox = []
  // Id of the question in flight. The page ignores frames with another id.
  let answering = null
  let said = ''
  let finishTurn = null
  let settling = Promise.resolve()
  // Settles the approval card on the page.
  let pending = null
  let stopping = false

  const emitTurn = (msg) => emit({ ...msg, ask: answering })

  const askSir = (command, description, signal) =>
    new Promise((resolve) => {
      pending?.(false)
      const settle = (ok) => {
        clearTimeout(timer)
        if (pending === settle) pending = null
        resolve(ok)
      }
      const timer = setTimeout(() => settle(false), APPROVAL_MS)
      signal?.addEventListener('abort', () => settle(false))
      pending = settle
      emitTurn({ type: 'approval', command, description })
    })

  function start() {
    day = new Date().toLocaleDateString('sv')
    inbox = []
    deliver = null
    const mine = (session = query({
      prompt: (async function* () {
        for (;;) {
          const text = inbox.shift() ?? (await new Promise((r) => (deliver = r)))
          if (text == null) return
          yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }
        }
      })(),
      options: {
        mcpServers: { ...remoteServers(), ...hud },
        // The persona is read at each session start, so an edit shows the next day or after a restart.
        systemPrompt: [
          readFileSync(join(homedir(), '.hermes/SOUL.md'), 'utf8'),
          note,
          'The map of this server, /home/jimby/CLAUDE.md:\n\n' + readFileSync(join(homedir(), 'CLAUDE.md'), 'utf8'),
        ].join('\n\n'),
        cwd: homedir(),
        // No settings files: this bridge is the only authority on permissions.
        settingSources: [],
        // Only the servers above. The account's claude.ai connectors stay out.
        strictMcpConfig: true,
        env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
        model: MODEL,
        thinking: { type: 'disabled' },
        // Jarvis reads. Every change goes to Claude Code through delegate_start.
        tools: ['Read', 'Grep', 'Glob', 'Bash', 'WebSearch', 'WebFetch'],
        maxTurns: 24,
        permissionMode: 'default',
        // Text arrives only in partial events.
        includePartialMessages: true,
        stderr: (line) => console.error('[claude]', line.trimEnd()),
        canUseTool: async (name, input, { signal }) => {
          let verdict = decide(name, input)
          if (verdict === 'ask') {
            const command = name === 'Bash' ? String(input.command) : `${name} ${JSON.stringify(input).slice(0, 300)}`
            verdict = (await askSir(command, String(input?.description ?? ''), signal)) ? 'allow' : 'deny'
          }
          console.log(`[jarvis] tool ${name} -> ${verdict}`)
          return verdict === 'allow'
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: 'Not allowed: sir did not approve it, or Jarvis may not use this tool.' }
        },
      },
    }))
    void pump(mine)
  }

  async function pump(mine) {
    try {
      for await (const msg of mine) {
        if (process.env.JARVIS_DEBUG === '1') console.log('[msg]', msg.type, msg.event?.type ?? msg.subtype ?? '')
        if (msg.type === 'stream_event') {
          const ev = msg.event
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
            said += ev.delta.text
            emitTurn({ type: 'text', delta: ev.delta.text })
          }
          // Drawing the HUD is not work to announce.
          if (ev?.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
            if (!ev.content_block.name.startsWith('mcp__jarvis')) emitTurn({ type: 'tool', name: ev.content_block.name })
          }
          // A line said before a tool call and the answer after it are two sentences.
          if (ev?.type === 'message_stop' && said && !said.endsWith(' ')) {
            said += ' '
            emitTurn({ type: 'text', delta: ' ' })
          }
        } else if (msg.type === 'result') {
          if (stopping) {
            // An interrupted turn reports nothing.
          } else if (msg.subtype === 'success') {
            emitTurn({ type: 'done', text: said.trim() || (msg.result ?? '') })
          } else {
            console.error('[jarvis] turn failed:', msg.subtype, msg.errors ?? '')
            emitTurn({ type: 'error', message: `The turn failed: ${msg.subtype}.` })
          }
          finishTurn?.()
          finishTurn = null
        }
      }
    } catch (err) {
      console.error('[jarvis] session error:', err)
      if (session === mine) emitTurn({ type: 'error', message: String(err?.message ?? err) })
    }
    // The stream has ended. The next question starts a new session.
    if (session === mine) {
      session = null
      finishTurn?.()
      finishTurn = null
    }
  }

  function stop() {
    pending?.(false)
    if (!session || !finishTurn) return
    stopping = true
    const stopped = new Promise((r) => {
      const prev = finishTurn
      finishTurn = () => (prev(), r())
    })
    // interrupt() resolves when the session is told to stop, not when it has stopped.
    settling = Promise.resolve(session.interrupt())
      .catch(() => {})
      .then(() => Promise.race([stopped, new Promise((r) => setTimeout(r, SETTLE_CAP_MS))]))
  }

  return {
    /** A new question ends the turn in flight. */
    ask(text, id) {
      stop()
      settling = settling.then(() => {
        if (session && day !== new Date().toLocaleDateString('sv')) {
          session.close()
          session = null
          deliver?.(null)
        }
        if (!session) start()
        answering = id
        said = ''
        stopping = false
        finishTurn = () => {}
        if (deliver) {
          const resolve = deliver
          deliver = null
          resolve(text)
        } else inbox.push(text)
      })
    },
    interrupt: stop,
    /** Anything but an explicit approval is a denial. */
    approve: (choice) => pending?.(choice === 'once'),
  }
}
