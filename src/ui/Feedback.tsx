import { useState } from 'react'
import { sendFeedback } from '../lib/bridge'
import { lastTurns } from '../lib/timeline'

/** Bottom-right button: a short note for sir, saved by the bridge to ~/.hermes/jarvis/feedback.jsonl
 *  with the last 3 turns' timeline. */
export function Feedback() {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState('')

  if (!open) {
    return (
      <button type="button" className="fb-btn" aria-label="Send feedback" title="Feedback" onClick={() => setOpen(true)}>
        ?
      </button>
    )
  }

  const close = () => {
    setOpen(false)
    setStatus('')
  }

  return (
    <form
      className="fb"
      role="dialog"
      aria-label="Feedback"
      onKeyDown={(e) => e.key === 'Escape' && close()}
      onSubmit={async (e) => {
        e.preventDefault()
        const field = e.currentTarget.elements.namedItem('fb') as HTMLTextAreaElement
        const text = field.value.trim()
        if (!text) return
        setStatus('Sending…')
        if (await sendFeedback(text, lastTurns(3))) {
          field.value = ''
          setStatus('Saved. Thank you.')
          setTimeout(close, 1200)
        } else {
          setStatus('Not saved: the bridge is not connected.')
        }
      }}
    >
      <p>Feedback or an issue</p>
      <textarea name="fb" rows={4} maxLength={4000} autoFocus aria-label="Feedback text" />
      {status && <small>{status}</small>}
      <div>
        <button type="button" onClick={close}>Cancel</button>
        <button type="submit" className="fb-send">Send</button>
      </div>
    </form>
  )
}
