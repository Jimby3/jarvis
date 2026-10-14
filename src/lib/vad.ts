import { MicVAD, utils } from '@ricky0123/vad-web'
import { audioCtx, getMic } from './audio'

/**
 * Voice-activity detection and segment capture.
 *
 * This is the piece that makes the assistant reliable, and it exists because
 * the browser's SpeechRecognition does not. That API dies silently under
 * always-on use — Chrome throttles it, it stops firing events, and nothing you
 * can catch tells you it has gone deaf.
 *
 * So the Silero VAD model (@ricky0123/vad-web) runs locally on every 32 ms
 * frame and says whether it is speech. A raw energy gate used to do this, and
 * it ended segments on soft word endings and mid-clause breaths. When Silero
 * hears speech end, it hands back the 16 kHz samples, padded with a little
 * pre-roll, and they go to the bridge as one WAV file. Detection is local and
 * fast, which is what makes barge-in feel natural; the words come back a moment
 * later from a real transcriber.
 *
 * Hearing himself is the one hard part. Silero hears JARVIS's voice through
 * the speakers as speech too. Two things handle it: getUserMedia is asked for
 * echo cancellation, which removes most of the playback, and while he is
 * speaking a segment also has to beat a raised energy threshold, so the
 * residue that leaks through is ignored. A text check after transcription is
 * the final backstop, in voice.ts.
 */

export type VadHandlers = {
  /** The signal crossed into speech. Instant; this is the barge-in trigger. */
  onStart: () => void
  /** Speech ended. The blob is one complete, decodable audio file. */
  onEnd: (audio: Blob, ms: number) => void
  /** 0..1 smoothed input level, for the caption/orb while capturing. */
  onLevel: (v: number) => void
  /** Capture is impossible — no microphone, or no MediaRecorder support. */
  onError: (message: string) => void
}

export type Vad = {
  stop: () => void
  /** Raise the trigger bar while JARVIS speaks, so his own playback leaking
   *  past echo cancellation does not register as the user talking. */
  setGuard: (on: boolean) => void
  live: () => boolean
  /** Hold to talk: record from the press, and end the segment on release. */
  hold: (on: boolean) => void
  /** Live internals, for the diagnostics panel. */
  meter: () => { energy: number; floor: number; threshold: number; speaking: boolean }
}

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** How far above the noise floor the signal must rise to count as loud.
 *  The floor tracks the room, so this is a ratio, not an absolute level. */
const TRIGGER_OVER_FLOOR = 2.6
/** While he is speaking, demand this much more, so residual echo is ignored. */
const GUARD_BOOST = 2.4

/**
 * No speech for this long ends the SEGMENT, not the turn (makeAssembler in
 * voice.ts decides that on the words). Silero tells a pause from a quiet
 * syllable, so this no longer has to cover soft word endings, only real gaps.
 * 650 ms on raw energy cut people off mid-clause; 900 ms of no speech lets
 * someone draw breath between clauses.
 */
const SILENCE_MS = 900
/** Speech must last this long before it counts. This is the barge-in delay. */
const MIN_SPEECH_MS = 250
/** Audio kept from before the detected start, so the first phoneme survives. */
const PRE_ROLL_MS = 400
/** Nobody speaks one segment for this long; cut it and transcribe what we have. */
const MAX_MS = 20000

/** The floor adapts slowly upward (a fan spinning up) and quickly downward (a
 *  door closing), so it settles to genuine ambient noise without chasing speech. */
const FLOOR_UP = 0.0008
const FLOOR_DOWN = 0.02

/** Where the model, worklet and ONNX runtime live. `npm run vendor:vad` copies them.
 *  A full URL, because the Vite dev server rewrites a bare path in ORT's dynamic
 *  import() to `?import` and then refuses to serve it from public/. */
const VAD_ASSETS = new URL('/vad/', location.href).href

const toWav = (samples: Float32Array): Blob =>
  new Blob([utils.encodeWAV(samples, 1, 16000, 1, 16)], { type: 'audio/wav' })

export async function startVad(h: VadHandlers): Promise<Vad> {
  const dead: Vad = { stop: () => {}, setGuard: () => {}, live: () => false, hold: () => {}, meter: () => ({ energy: 0, floor: 0, threshold: 0, speaking: false }) }
  let stream: MediaStream
  try {
    stream = await getMic()
  } catch (err) {
    h.onError(
      err instanceof DOMException && err.name === 'NotAllowedError'
        ? 'Microphone access denied — voice input is unavailable.'
        : 'No microphone available.',
    )
    return dead
  }

  const ctx = audioCtx()
  const source = ctx.createMediaStreamSource(stream)
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 1024
  analyser.smoothingTimeConstant = 0.35
  source.connect(analyser)
  const buf = new Float32Array(analyser.fftSize)

  let stopped = false
  let guard = false
  let held = false
  let floor = 0.01
  let smoothEnergy = 0
  let threshold = 0

  // Segment state. Silero owns start and end; these track what we do with it.
  let speaking = false
  let speechStartedAt = 0
  let echo = false // started while he spoke and too quiet to be the user
  let heldFrames: Float32Array[] | null = null // hold to talk: every frame since the press
  let recent: Float32Array[] = [] // the last PRE_ROLL_MS of frames, so a press keeps the word that started it
  let cutting = false // MAX_MS reached; waiting for the forced end
  let raf = 0

  const rms = (): number => {
    analyser.getFloatTimeDomainData(buf)
    let sum = 0
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
    return Math.sqrt(sum / buf.length)
  }

  const finish = (samples: Float32Array) => {
    const ms = speechStartedAt ? performance.now() - speechStartedAt : 0
    speaking = false
    speechStartedAt = 0
    cutting = false
    console.info(`[vad] end: ${Math.round(ms)}ms, ${(samples.length / 16000).toFixed(2)}s audio${held ? ' (held)' : ''}`)
    h.onEnd(toWav(samples), ms)
  }

  let vad: MicVAD
  try {
    vad = await MicVAD.new({
      model: 'v5',
      baseAssetPath: VAD_ASSETS,
      onnxWASMBasePath: VAD_ASSETS,
      audioContext: ctx,
      // The mic is shared (audio.ts). Never let the VAD stop its tracks.
      getStream: async () => stream,
      pauseStream: async () => {},
      resumeStream: async () => stream,
      redemptionMs: SILENCE_MS,
      minSpeechMs: MIN_SPEECH_MS,
      preSpeechPadMs: PRE_ROLL_MS,
      // Pausing hands back the speech so far. MAX_MS uses that to cut a segment.
      submitUserSpeechOnPause: true,
      onSpeechStart: () => {
        if (heldFrames) return
        speaking = true
        speechStartedAt = performance.now()
        echo = false
      },
      onSpeechRealStart: () => {
        if (heldFrames) return
        // Silero hears his voice as speech too. While he talks, the user must
        // also be louder than the leak past echo cancellation.
        echo = guard && smoothEnergy < threshold
        console.info(`[vad] start${echo ? ': ignored as echo' : ''} (energy ${smoothEnergy.toFixed(4)}, threshold ${threshold.toFixed(4)})`)
        if (!echo) h.onStart()
      },
      onVADMisfire: () => {
        if (heldFrames) return
        console.info('[vad] misfire: speech too short')
        speaking = false
        speechStartedAt = 0
      },
      onSpeechEnd: (audio) => {
        if (heldFrames || !speaking) return
        if (echo) {
          speaking = false
          speechStartedAt = 0
          return
        }
        finish(audio)
      },
      onFrameProcessed: (_probs, frame) => {
        if (heldFrames) return void heldFrames.push(frame.slice())
        recent.push(frame.slice())
        if (recent.length * frame.length > (PRE_ROLL_MS * 16000) / 1000) recent.shift()
        if (speaking && !cutting && performance.now() - speechStartedAt >= MAX_MS) {
          cutting = true
          void vad.pause().then(() => {
            cutting = false
            return vad.start()
          })
        }
      },
    })
    await vad.start()
  } catch (err) {
    console.error('[vad] Silero failed to load: ' + String((err as Error)?.stack ?? err))
    source.disconnect()
    h.onError('Voice detection failed to load — voice input is unavailable.')
    return dead
  }

  const tick = () => {
    if (stopped) return
    raf = requestAnimationFrame(tick)

    const energy = rms()
    smoothEnergy += (energy - smoothEnergy) * 0.5
    h.onLevel(Math.min(1, smoothEnergy * 12))

    // Adapt the floor only when we are confident this is not speech.
    if (!speaking) {
      const rate = smoothEnergy > floor ? FLOOR_UP : FLOOR_DOWN
      floor += (smoothEnergy - floor) * rate
      floor = Math.max(floor, 0.0015)
    }
    threshold = floor * TRIGGER_OVER_FLOOR * (guard ? GUARD_BOOST : 1)
  }

  tick()

  return {
    stop: () => {
      stopped = true
      speaking = false // destroy submits the open segment; drop it
      cancelAnimationFrame(raf)
      void vad.destroy()
      try {
        source.disconnect()
      } catch {
        /* noop */
      }
    },
    setGuard: (on) => {
      guard = on
    },
    live: () => !stopped,
    hold: (on) => {
      held = on
      if (on) {
        heldFrames = recent
        recent = []
        if (!speaking) speechStartedAt = performance.now()
        speaking = true
        echo = false
      } else if (heldFrames) {
        const frames = heldFrames
        heldFrames = null
        const all = new Float32Array(frames.reduce((n, f) => n + f.length, 0))
        frames.reduce((at, f) => (all.set(f, at), at + f.length), 0)
        finish(all)
        // Whatever Silero buffered during the hold was just sent. finish() set
        // speaking false, so the segment this pause submits is dropped.
        void vad.pause().then(() => vad.start())
      }
    },
    meter: () => ({ energy: smoothEnergy, floor, threshold, speaking }),
  }
}
