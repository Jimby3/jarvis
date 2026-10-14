import { sendTurnEvent } from './bridge'

/**
 * The per-turn timeline: what happened to one question, in order, with times.
 *
 * Two ids, because a turn is heard before it is asked. Hearing events (VAD,
 * STT, hold) collect under `hearing` until `asked()` makes it the turn being
 * answered; answer events (token, audio, interrupt) go to that turn.
 * The bridge appends every event to ~/.hermes/jarvis/turns.jsonl.
 */

export type TurnEvent = { id: string; ev: string; at: number; ms: number; text?: string }

let hearing = ''
let answering = ''
const recent: TurnEvent[] = []
if (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__turns = recent

const newId = () => new Date().toISOString().slice(11, 23).replace(/[:.]/g, '')

function mark(id: string, ev: string, text?: string) {
  const at = Date.now()
  const first = recent.find((e) => e.id === id)
  const e: TurnEvent = { id, ev, at, ms: first ? at - first.at : 0 }
  if (text) e.text = text.slice(0, 200)
  recent.push(e)
  if (recent.length > 300) recent.splice(0, recent.length - 300)
  sendTurnEvent(e)
}

/** Before the question is sent: VAD, STT, hold. */
export function heard(ev: string, text?: string) {
  if (!hearing) hearing = newId()
  mark(hearing, ev, text)
}

/** The question goes to the brain. Everything heard so far belongs to it. */
export function asked(text: string) {
  answering = hearing || newId()
  hearing = ''
  mark(answering, 'ask', text)
}

/** After the question is sent: tokens, audio, interrupts. */
export function answered(ev: string, text?: string) {
  if (answering) mark(answering, ev, text)
}

/** Every event of the last `n` turns, for a feedback note. */
export function lastTurns(n: number): TurnEvent[] {
  const ids = [...new Set(recent.map((e) => e.id))].slice(-n)
  return recent.filter((e) => ids.includes(e.id))
}
