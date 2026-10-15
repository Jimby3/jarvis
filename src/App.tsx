import { useEffect, useRef } from 'react'
import { Scene } from './scene/Scene'
import { Hud } from './ui/Hud'
import { Boot } from './ui/Boot'
import { Ignition } from './ui/Ignition'
import { Diagnostics } from './ui/Diagnostics'
import { Feedback } from './ui/Feedback'
import { Tasks } from './ui/Tasks'
import { useStore } from './store'
import { startVoice, type Voice, type VoiceMode } from './lib/voice'
import { report } from './lib/bridge'
import { answered, asked, heard } from './lib/timeline'
import { createSpeaker, cycleVoice, currentVoiceName } from './lib/tts'
import * as sfx from './lib/sfx'
import * as music from './lib/music'
import * as hands from './lib/hands'
import { listenForClap } from './lib/clap'
import * as camera from './lib/camera'
import * as kokoro from './lib/kokoro'
import { TTS_ENGINE } from './config'
import { forTool, attention } from './lib/fillers'
import {
  ask,
  warm,
  interrupt,
  watchServers,
  watchPanels,
  watchBlades,
  watchCapture,
  watchUi,
  watchApproval,
  approve,
  watchConnection,
  connectedLabels,
  usingBridge,
  type Msg,
} from './lib/brain'
import { startAnalyser, micLevel } from './lib/audio'
import { probeCapabilities } from './lib/capabilities'
import { env } from './config'

/**
 * The conversation.
 *
 * This used to be a sequential loop — greet, await a capture, await an answer,
 * repeat — with the microphone opened and closed around each step. That shape
 * cannot be interrupted: while it is awaiting the answer, nothing is listening,
 * so there is no way for the user to get a word in.
 *
 * It is an event machine now. The voice loop runs continuously and pushes
 * events at us; every one of them is legal in every phase. Saying anything at
 * all stops him talking, and whatever you say next becomes the new turn.
 */

/** How long to wait for someone to start speaking after he wakes. Generous:
 *  people say his name and *then* think about what they wanted. */
const AWAIT_SPEECH_MS = 14000

/** After an answer, how long the mic stays open for a follow-up before he
 *  drops back to standby. Long enough that you don't have to say the name
 *  again to continue a thought. */
const FOLLOW_UP_MS = 30000

/** Off by default: an open microphone takes every voice in the room as sir's. */
const handsFree = () => useStore.getState().handsFree

/** crypto.randomUUID needs a secure context, which a LAN address over plain
 *  http is not. Not worth failing a whole turn over an id. */
const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `id${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** The same mishearings voice.ts accepts for the wake word — otherwise a turn
 *  that woke him as "travis" gets that word sent on to the model as a question. */
const NAME = '(?:jarvis|jarvys|jervis|travis|jarviss|java\'s|jarv)'
/** A bare vocative — "Jarvis", "hey jarvis" — with nothing asked. */
const BARE_NAME = new RegExp(`^(?:hey|hi|ok|okay|yo)?\\s*${NAME}[\\s,.!?]*$`, 'i')
/** A leading vocative on a real command: "Jarvis, what's the weather". */
const LEADING_NAME = new RegExp(`^(?:hey|hi|ok|okay|yo)?\\s*${NAME}\\b[\\s,.:!?-]*`, 'i')
/** His name anywhere in the sentence. */
const ADDRESSED = new RegExp(`\\b${NAME}\\b`, 'i')
/** Words that stop him mid-answer without asking anything. At the end too: a
 *  pause can join "stop" to room speech before it in one utterance. */
const HALT_WORDS = 'stop|wait|cancel|enough|quiet|hold on|shut up|never ?mind|forget it'
const HALT = new RegExp(`^(?:${HALT_WORDS})\\b|\\b(?:${HALT_WORDS})[\\s.!?]*$`, 'i')

export default function App() {
  const store = useStore
  const phase = useStore((s) => s.phase)
  const approval = useStore((s) => s.approvals[0] ?? null)
  const micPhone = useStore((s) => s.micPhone)
  const restartVoice = useRef<(() => Promise<void>) | null>(null)
  // The Microphone setting changed: start the voice loop on the other engine.
  useEffect(() => {
    void restartVoice.current?.()
  }, [micPhone])
  const decide = (yes: boolean) => {
    const head = store.getState().approvals[0]
    if (!head) return
    approve(head.id, yes)
    store.getState().dropApproval(head.id)
  }
  const history = useRef<Msg[]>([])
  const speaker = useRef<ReturnType<typeof createSpeaker> | null>(null)
  const voice = useRef<Voice | null>(null)

  /**
   * Monotonic turn counter. Every await in a turn checks it on the way out:
   * if it has moved, that turn was superseded by a barge-in and must not touch
   * the phase, the speaker, or the busy state on its way to the floor.
   */
  const turn = useRef(0)
  /** The question that has no answer yet. A pause can split one thought in two. */
  const unanswered = useRef('')
  const booting = useRef(false)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const voicePoll = useRef<ReturnType<typeof setInterval> | null>(null)

  // -- helpers --------------------------------------------------------------

  const clearIdle = () => {
    if (idleTimer.current) clearTimeout(idleTimer.current)
    idleTimer.current = null
  }

  const silence = () => {
    speaker.current?.cancel()
    speaker.current = null
  }

  const goDormant = () => {
    clearIdle()
    silence()
    turn.current++
    const s = store.getState()
    s.setCaption('')
    s.setActiveTool(null)
    music.working(false)
    music.duck(false)
    sfx.duck(false)
    s.setPhase('dormant')
  }

  /** Open the mic and wait. `window` is how long before he gives up. */
  const listen = (window: number) => {
    clearIdle()
    const s = store.getState()
    s.setCaption('')
    s.setPhase('listening')
    sfx.play('listen')
    idleTimer.current = setTimeout(goDormant, window)
  }

  // -- one turn -------------------------------------------------------------

  const tapAsk = useRef((_said: string) => {})
  const respond = async (said: string): Promise<void> => {
    const busy = ['thinking', 'tooling', 'speaking'].includes(store.getState().phase)
    if (busy) answered('interrupt', unanswered.current ? 'continuation' : 'new question')
    const mine = ++turn.current
    const stale = () => mine !== turn.current
    // He kept talking after a pause: this is the rest of the question, not a new one.
    if (unanswered.current) said = `${unanswered.current} ${said}`
    unanswered.current = said
    asked(said)

    clearIdle()
    const s = store.getState()
    // A new question drops the old one; the brain denies a command nobody answers.
    s.dropApproval('brain')
    // Last turn's panels and blades go now, before the new answer starts
    // putting its own up. Anything the model marked sticky survives.
    s.clearPanels()
    s.clearBlades()
    s.setCaption('')
    s.pushTurn({ id: newId(), role: 'user', text: said })
    s.setPhase('thinking')

    // A second question must not talk over the answer to the first.
    silence()
    const spk = createSpeaker()
    speaker.current = spk
    sfx.duck(true)
    music.duck(true)

    const turnId = newId()
    let started = false
    let filled = false

    try {
      const { text } = await ask(said, history.current, {
        onText: (delta) => {
          if (stale()) return
          if (!started) {
            answered('first-token')
            started = true
            unanswered.current = ''
            store.getState().setPhase('speaking')
            // The answer arriving is what ends the tool phase — a timer would
            // clear the readout while a slow tool was still running.
            store.getState().setActiveTool(null)
            music.working(false)
            store.getState().pushTurn({ id: turnId, role: 'jarvis', text: '' })
          }
          store.getState().appendToLastTurn(delta)
          spk.push(delta)
        },
        onTool: (name) => {
          if (stale()) return
          // Only claim the tooling phase while he has nothing to say yet.
          // Setting it unconditionally pinned the machine in 'tooling' for the
          // rest of any answer that called a tool after it started talking,
          // which also broke the reactor's lip-sync for the remainder.
          if (!started) store.getState().setPhase('tooling')
          store.getState().setActiveTool(name)
          // Say something the moment work starts — a tool can take ten seconds
          // and silence that long reads as a crash. Once per turn only; a
          // chain of five tools shouldn't produce five apologies.
          if (!filled && !started) {
            filled = true
            spk.say(forTool(name))
          }
        },
      })

      if (stale()) return

      // The bridge keeps conversation state in its own session, so history is
      // only threaded through on the direct path.
      if (!usingBridge) {
        history.current.push({ role: 'user', content: said })
        history.current.push({ role: 'assistant', content: text || '…' })
        if (history.current.length > 16) {
          history.current = history.current.slice(-16)
        }
      }

      await spk.end()
      if (stale()) return
      answered('done')
      sfx.play('done')
    } catch (err) {
      if (stale()) return
      answered('error', err instanceof Error ? err.message : String(err))
      console.error(err)
      sfx.play('error')
      store
        .getState()
        .setError(err instanceof Error ? err.message : 'Something went wrong.')
    } finally {
      if (!stale()) {
        unanswered.current = ''
        speaker.current = null
        sfx.duck(false)
        music.duck(false)
        store.getState().setActiveTool(null)
        store.getState().dropApproval('brain')
        music.working(false)
        // Stay open. Having to say his name again to add one more sentence is
        // the difference between a conversation and a vending machine.
        if (handsFree()) listen(FOLLOW_UP_MS)
        else goDormant()
      }
    }
  }

  // -- voice events ---------------------------------------------------------

  /** What the voice loop should do with what it hears, derived from phase. */
  const mode = (): VoiceMode => {
    switch (store.getState().phase) {
      case 'offline':
      case 'boot':
        return 'deaf'
      case 'dormant':
        // Without hands-free he listens only after the Talk button.
        return handsFree() ? 'wake' : 'deaf'
      case 'waking':
      case 'listening':
        return 'command'
      default:
        return 'guard' // thinking, tooling, speaking
    }
  }

  const onWake = (trailing: string) => {
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot') return
    heard('wake', trailing)

    store.getState().setError(null)
    sfx.play('wake')

    // "Jarvis, what's happening in AI this week" in one breath. Waiting for a
    // greeting he didn't need is the most common way an assistant wastes time.
    if (trailing) {
      void respond(trailing)
      return
    }

    store.getState().setPhase('waking')

    // Answer to his name. Deliberately NOT awaited any more: the microphone is
    // already open and the echo filter knows his voice, so the user can talk
    // straight over the greeting instead of waiting it out.
    const greeting = createSpeaker()
    speaker.current = greeting
    greeting.say(attention())
    void greeting.end()

    listen(AWAIT_SPEECH_MS)
  }

  /**
   * Someone started talking. This is the whole point of the rewrite: he stops,
   * immediately, whatever he was doing.
   */
  const onSpeechStart = (cause: string) => {
    clearIdle()
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') return
    // A spoken "confirm" must not cut off the turn that waits for it.
    if (store.getState().approvals.length) return

    const wasBusy =
      phase === 'thinking' || phase === 'tooling' || phase === 'speaking'

    silence()
    if (wasBusy) {
      answered('interrupt', cause)
      // Abandon the answer in flight. The turn counter moves in respond()'s
      // replacement; bumping it here covers the case where nothing replaces it.
      turn.current++
      interrupt()
      store.getState().setActiveTool(null)
      music.working(false)
      sfx.duck(false)
      music.duck(false)
    }
    store.getState().setPhase('listening')
  }

  /** Start a turn without the wake word: Space on a keyboard, the button on a phone. */
  const talk = () => {
    const phase = store.getState().phase
    if (phase === 'offline') {
      void powerOn()
    } else if (phase === 'boot') {
      /* ignore — the boot sequence owns the phase until it finishes */
    } else if (
      phase === 'thinking' ||
      phase === 'tooling' ||
      phase === 'speaking'
    ) {
      onSpeechStart('space')
      listen(AWAIT_SPEECH_MS)
    } else {
      onWake('')
    }
  }

  /** Hold the circle to talk: he listens from the press and answers on release. */
  const holding = useRef(false)
  const holdStart = () => {
    const s = store.getState()
    report(`hold in phase ${s.phase}, mic ${s.micPhone ? 'phone' : 'server'}, hands-free ${s.handsFree}`)
    heard('hold-start', s.phase)
    if (s.phase !== 'dormant') onSpeechStart('hold') // stops an answer in flight
    listen(AWAIT_SPEECH_MS)
    clearIdle() // no standby while the finger is down
    holding.current = true
    voice.current?.hold(true)
  }
  const holdEnd = () => {
    if (store.getState().phase !== 'listening') return
    // Pointer up and pointer leave both fire on one release.
    if (!holding.current) return
    holding.current = false
    heard('hold-end')
    voice.current?.hold(false)
    clearIdle()
    idleTimer.current = setTimeout(goDormant, AWAIT_SPEECH_MS)
  }

  const onUtterance = (text: string) => {
    const phase = store.getState().phase
    if (phase === 'offline' || phase === 'boot' || phase === 'dormant') return

    // People keep using his name as a vocative once they're already talking to
    // him. Strip it rather than sending "jarvis" to the model as a question.
    // While he thinks or talks the mic still hears the room. On a phone speech
    // does not stop him (see startLoop), so only words meant for him count here.
    const busy = phase === 'thinking' || phase === 'tooling' || phase === 'speaking'
    if (BARE_NAME.test(text)) {
      if (busy) onSpeechStart('name')
      listen(AWAIT_SPEECH_MS)
      return
    }
    const said = text.replace(LEADING_NAME, '').trim()
    if (store.getState().approvals.length) {
      // Only the exact word counts. Any other speech leaves the card open.
      const word = said.toLowerCase().replace(/[^a-z]/g, '')
      if (word === 'confirm') decide(true)
      else if (word === 'deny' || word === 'cancel') decide(false)
      return
    }
    if (busy && HALT.test(said)) {
      onSpeechStart('stop word')
      listen(AWAIT_SPEECH_MS)
      return
    }
    // Before his answer starts, speech is the rest of the open question (respond joins them).
    if (busy && !ADDRESSED.test(text) && !unanswered.current) {
      report(`dropped: room speech while he talks: "${said.slice(0, 60)}"`)
      heard('drop', 'room speech while he talks')
      return
    }
    if (!said) {
      listen(AWAIT_SPEECH_MS)
      return
    }

    void respond(said)
  }

  const onPartial = (text: string) => {
    // Live text is for his turn only. A late result while Jarvis answers stuck over the log (2026-10-14).
    if (store.getState().phase !== 'listening') return
    store.getState().setCaption(text)
  }

  const onVoiceError = (message: string) => {
    store.getState().setError(message)
  }

  // -- power on -------------------------------------------------------------

  const powerOn = async () => {
    // The ignition button and the space bar can both land here, and the phase
    // only moves after the first await — so without this a double press boots
    // twice, arming two voice loops and two download polls.
    if (booting.current) return
    booting.current = true

    try {
      await ignite()
    } catch (err) {
      // The guard must not outlive a failed boot. Audio unlock can be refused,
      // the microphone prompt dismissed, the bridge unreachable at the wrong
      // moment — and with the flag still latched the ignition button was dead
      // for the rest of the page, recoverable only by reloading. Reset it and
      // put the button back so the user can simply press it again.
      booting.current = false
      console.error('[jarvis] power-up failed:', err)
      store.getState().setPhase('offline')
      store
        .getState()
        .setError(
          err instanceof Error
            ? `Power-up failed: ${err.message}`
            : 'Power-up failed. Click to try again.',
        )
    }
  }

  const ignite = async () => {
    const s = store.getState()

    // Must happen inside the click handler — browsers won't start an
    // AudioContext or speech synthesis without a user gesture.
    await sfx.unlockAudio()

    s.setPhase('boot')

    watchServers((servers) => store.getState().setConnected(servers))
    watchPanels((panel) => store.getState().pushPanel(panel))
    watchBlades((blade) => store.getState().pushBlade(blade))

    /**
     * JARVIS asking to see something.
     *
     * Announced on screen for as long as it takes, with whatever he said he was
     * looking for. The camera's own light is on too, but a hardware light that
     * appears with no explanation is exactly the thing that makes people
     * distrust an assistant — so the interface says it before they have to ask.
     */
    watchCapture(async (req) => {
      const note =
        req.mode === 'watch'
          ? req.when === 'past'
            ? req.reason || 'reviewing the last few seconds'
            : `${req.reason || 'watching'} · ${req.seconds}s`
          : req.reason || 'taking a look'
      store.getState().setLooking(note)

      // The past is only available if something has been remembering it, and
      // that only happens while the camera is on screen. Answering plainly
      // beats opening the camera and recording the next few seconds instead,
      // which is a different question from the one that was asked.
      if (req.mode === 'watch' && req.when === 'past' && camera.bufferedSeconds() < 1) {
        store.getState().setLooking(null)
        return {
          error:
            'There is no recent footage — the camera has to be open on screen ' +
            'for me to remember what just happened. Ask me to open the camera, ' +
            'and I can watch from then on.',
        }
      }

      // Held for the whole capture. Without this the stream can be torn down by
      // whoever else was using it half way through a six-second watch.
      let held = false
      try {
        await camera.holdCamera()
        held = true
        if (req.mode === 'look') return camera.grabFrame()
        if (req.when === 'past') {
          const grid = camera.recentGrid(req.seconds, 9)
          return grid ?? { error: 'There is not enough recent footage to review.' }
        }
        return await camera.watchAhead(req.seconds, 9)
      } catch (err) {
        return {
          error:
            (err as DOMException)?.name === 'NotAllowedError'
              ? 'The camera is not permitted, so I cannot see anything.'
              : `The camera could not be read: ${(err as Error)?.message ?? err}`,
        }
      } finally {
        if (held) camera.releaseCamera()
        store.getState().setLooking(null)
      }
    })

    // The interface is JARVIS's to drive. These arrive out of band, pushed
    // mid-turn the way panels are, so a command can retint the reactor or put
    // something into orbit while he is still speaking the sentence about it.
    watchApproval((a, id) => (a ? store.getState().addApproval(a) : store.getState().dropApproval(id)))

    watchUi((op, args) => {
      const s = store.getState()
      const a = (args ?? {}) as Record<string, never>
      switch (op) {
        case 'patch':
          s.applyUi(args)
          break
        case 'orbit':
          if (a.action === 'add') s.addOrbit(args)
          else if (a.action === 'remove') s.removeOrbit(String(a.id))
          else s.clearOrbits()
          break
        case 'effect':
          s.fireEffect(a.kind)
          break
        case 'reset':
          s.resetUi()
          break
        case 'screen':
          s.clearScreen(a.what ?? 'all')
          break
        default:
          console.warn('[jarvis] unknown ui op:', op, args)
      }
    })
    // In bridge mode the conversation lives in the agent session, which is tied
    // to the socket — so a drop silently wipes his memory while the transcript
    // on screen still shows it. Better to say so than to let him quietly forget.
    watchConnection((state) => {
      if (state === 'lost') {
        store.getState().setError('Bridge connection lost — reconnecting.')
      } else if (state === 'reconnected') {
        store.getState().setError(null)
      }
    })
    const warming = warm().catch((err: Error) => s.setError(err.message))
    // The start-up animation gets one second, no more.
    const shown = new Promise((r) => setTimeout(r, 1000))
    // Started here so it runs beside the connection, not after it. It never throws.
    const probing = probeCapabilities()

    if (!usingBridge && !env.anthropicKey) {
      s.setError(
        'No Anthropic API key — copy .env.example to .env.local and set VITE_ANTHROPIC_API_KEY.',
      )
    }

    // Pull the neural voice down during the boot sequence so the first
    // "Hey Jarvis" isn't waiting on an 86MB download. Deliberately not awaited
    // — if it's slow, JARVIS comes up on the system voice and swaps over the
    // moment the model is ready.
    if (TTS_ENGINE === 'kokoro') {
      void kokoro.load()
      voicePoll.current = setInterval(() => {
        const p = kokoro.loadProgress()
        if (kokoro.isReady() || kokoro.isUnavailable()) {
          store.getState().setBootNote('')
          if (voicePoll.current) clearInterval(voicePoll.current)
          voicePoll.current = null
        } else if (p > 0 && p < 1) {
          store.getState().setBootNote(`voice ${Math.round(p * 100)}%`)
        }
      }, 200)
    }

    await warming
    store.getState().setConnected(connectedLabels())
    store.getState().setVoice(currentVoiceName())

    // The analyser is what makes the reactor pulse with your voice. It needs a
    // getUserMedia stream; speech recognition does not, and gets its own. So a
    // failure here costs the animation and nothing else — saying "voice input
    // is unavailable" was both alarming and untrue.
    try {
      await startAnalyser()
    } catch {
      console.warn(
        '[jarvis] no microphone stream — the reactor will not pulse with your ' +
          'voice. Speech recognition is unaffected.',
      )
    }

    // Ask the bridge which speech engines exist before the loop starts, so the
    // first turn already uses ElevenLabs when a key is present and the browser
    // fallback when it is not — no flag, no reload.
    await probing

    // One voice loop, running until the page closes or the Microphone setting changes.
    const startLoop = () => startVoice({
      mode,
      onWake,
      onSpeechStart: () => {
        // The tool sound and the working music reach a phone's own microphone
        // and read as a barge-in. Loudness alone stops him only mid-sentence.
        const s = store.getState()
        // Talking in the listen window: do not stand down before the words arrive.
        if (s.phase === 'listening' && idleTimer.current) {
          clearIdle()
          idleTimer.current = setTimeout(goDormant, AWAIT_SPEECH_MS)
          return
        }
        if (s.phase !== 'speaking' || s.activeTool) return
        // A phone's speaker sits beside its microphone, so his own voice reads
        // as a barge-in and cuts him off. On a phone a press on the circle stops him.
        if (matchMedia('(pointer: coarse)').matches) return answered('barge-in-ignored', 'phone')
        onSpeechStart('barge-in')
      },
      onPartial,
      onUtterance,
      onError: onVoiceError,
    })
    voice.current = await startLoop()
    restartVoice.current = async () => {
      voice.current?.stop()
      voice.current = await startLoop()
    }
    await shown

    store.getState().setPhase('dormant')
  }

  // -- clap to start --------------------------------------------------------

  /**
   * A clap brings him up, as an alternative to the button.
   *
   * Only while the ignition screen is showing, and torn down the moment he
   * boots — the microphone is about to belong to the voice loop, and two
   * analysers arguing over the same stream is how you get an assistant that
   * hears half of what you say.
   *
   * Deliberately silent about failure. If the microphone is refused, or has not
   * been granted yet, the button is still right there; announcing an error
   * about a feature nobody asked for would be worse than quietly doing without.
   */
  useEffect(() => {
    if (phase !== 'offline') return
    let live: { stop: () => void } | null = null
    let gone = false
    void listenForClap(() => {
      if (!gone) void powerOn()
    }).then((l) => {
      if (gone) l.stop()
      else live = l
    })
    return () => {
      gone = true
      live?.stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase])

  // A tap on a blade button (Blades.tsx) is a typed question. The ref keeps this render's handlers.
  tapAsk.current = (said: string) => {
    onSpeechStart('typed')
    void respond(said)
  }
  useEffect(() => {
    const onAsk = (e: Event) => tapAsk.current((e as CustomEvent<string>).detail)
    window.addEventListener('jarvis-ask', onAsk)
    return () => window.removeEventListener('jarvis-ask', onAsk)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // -- level pump + keys ----------------------------------------------------

  useEffect(() => {
    let raf = 0

    const pump = () => {
      const st = store.getState()
      // While speaking, follow JARVIS's own output rather than the mic, so the
      // orb lip-syncs instead of reacting to room noise.
      const lvl =
        st.phase === 'speaking' && speaker.current
          ? speaker.current.level()
          : micLevel()
      st.setLevel(lvl)
      raf = requestAnimationFrame(pump)
    }
    pump()

    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return

      // V auditions the next British voice installed on this machine. Which
      // ones exist varies per Mac, so hearing them beats trusting a ranking.
      // Bare V only — ⌘V and ⌃V are paste, and swallowing those was rude.
      if (
        e.key === 'v' &&
        !e.repeat &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        e.preventDefault()
        const name = cycleVoice()
        store.getState().setVoice(name)
        silence()
        const demo = createSpeaker()
        speaker.current = demo
        demo.say(`Voice set to ${name.replace(/\(.*?\)/g, '').trim()}. At your service, sir.`)
        void demo.end()
        return
      }

      // G puts the camera on and starts tracking hands. Off by default and
      // never implicit: a webcam that turns itself on because an interface
      // thought it might be useful is not a trade anyone agreed to.
      if (e.key === 'g' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        const on = store.getState().gestures
        if (on) {
          hands.disableHands()
          store.getState().setGestures(false)
        } else {
          store.getState().setError(null)
          void hands
            .enableHands()
            .then(() => store.getState().setGestures(true))
            .catch((err: Error) => {
              store.getState().setGestures(false)
              store
                .getState()
                .setError(
                  err?.name === 'NotAllowedError'
                    ? 'Camera access denied — gesture control is unavailable.'
                    : `Gesture control failed to start: ${err?.message ?? err}`,
                )
            })
        }
        return
      }

      // T speaks a fixed line, bypassing the wake word, the recogniser and the
      // model entirely. When "I can't hear him" is the report, this is the one
      // keypress that separates a broken voice engine from a broken voice loop
      // — and it prints the verdict rather than making you infer it.
      if (e.key === 't' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        silence()
        const t = createSpeaker()
        speaker.current = t
        t.say('Audio test. If you can hear this, speech output is working, sir.')
        void t.end().then(() => {
          const d = (window as unknown as Record<string, Record<string, unknown>>).__tts
          console.info('[jarvis] audio test →', d)
          if (d && d.started === 0 && d.rescued === 0) {
            store.getState().setError(
              `No sound produced. engine=${d.engine} voice=${d.voice} error=${d.lastError || 'none'}`,
            )
          }
        })
        return
      }

      // Escape stands the whole thing down — the one thing the old build had
      // no key for at all.
      if (e.key === 'Escape') {
        e.preventDefault()
        if (store.getState().phase !== 'offline') goDormant()
        return
      }

      // Space starts a turn without the wake word.
      if (e.code !== 'Space' || e.repeat) return
      e.preventDefault()
      talk()
    }
    window.addEventListener('keydown', onKey)

    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('keydown', onKey)
      clearIdle()
      if (voicePoll.current) clearInterval(voicePoll.current)
      voice.current?.stop()
      speaker.current?.cancel()
      // The camera must not outlive the page that turned it on.
      hands.disableHands()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <>
      <Scene />
      <Hud />
      <Boot />
      <Diagnostics />
      <Ignition onStart={() => void powerOn()} />
      {approval && (
        <div className="approval" role="alertdialog" aria-label="Approve command">
          <p>{approval.from ? `${approval.from} wants to run` : 'Jarvis wants to run'}</p>
          {approval.context && <blockquote>{approval.context}</blockquote>}
          <pre>{approval.command}</pre>
          <div>
            <button type="button" onClick={() => decide(false)}>Deny</button>
            <button type="button" className="approval-yes" onClick={() => decide(true)}>Approve</button>
          </div>
          <small>Tap, or say "confirm" or "deny".</small>
        </div>
      )}
      {phase !== 'offline' && phase !== 'boot' && (
        <button
          type="button"
          className="hold"
          aria-label="Hold to talk"
          onPointerDown={holdStart}
          onPointerUp={holdEnd}
          onPointerCancel={holdEnd}
          onPointerLeave={holdEnd}
          onContextMenu={(e) => e.preventDefault()}
        />
      )}
      {phase !== 'offline' && phase !== 'boot' && (
        <form
          className="ask"
          onSubmit={(e) => {
            e.preventDefault()
            const field = e.currentTarget.elements.namedItem('q') as HTMLInputElement
            const said = field.value.trim()
            if (!said) return
            field.value = ''
            onSpeechStart('typed') // stops an answer in flight
            void respond(said)
          }}
        >
          <input name="q" placeholder="Type to Jarvis" autoComplete="off" aria-label="Message to Jarvis" />
        </form>
      )}
      {phase !== 'offline' && phase !== 'boot' && <Feedback />}
      {phase !== 'offline' && phase !== 'boot' && <Tasks />}
    </>
  )
}
