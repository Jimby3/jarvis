import { useEffect, useState } from 'react'
import { showTask, watchTasks, type TaskRow } from '../lib/bridge'
import { useStore } from '../store'

/**
 * Top-right panel: Claude Code tasks from scripts/delegate, live from the bridge. A tap opens the task.
 * While a blade is open, it shrinks to one line of counts, so it does not cover the blade. A tap opens it.
 */
export function Tasks() {
  const [tasks, setTasks] = useState<TaskRow[]>([])
  const [open, setOpen] = useState(false)
  const blades = useStore((s) => s.blades.length)
  useEffect(() => watchTasks(setTasks), [])
  if (!tasks.length) return null

  if (blades && !open) {
    const count = (state: string) => tasks.filter((t) => t.state === state).length
    const summary = ['running', 'question', 'queued'].map((s) => count(s) && `${count(s)} ${s}`).filter(Boolean).join(' · ')
    return (
      <aside className="tasks">
        <button type="button" className="task task-chip" onClick={() => setOpen(true)}>
          TASKS {summary ? `· ${summary}` : '· none open'}
        </button>
      </aside>
    )
  }

  return (
    <aside className="tasks" aria-label="Claude tasks">
      <button type="button" className="rail-title tasks-title" onClick={() => setOpen(false)} disabled={!blades}>
        TASKS
      </button>
      {tasks.map((t) => (
        <button
          key={t.id}
          type="button"
          className={`task task-${t.state}`}
          title={t.task}
          onClick={() => {
            setOpen(false)
            showTask(t.id)
          }}
        >
          <span className="task-head">
            <span className="task-state">{t.state === 'queued' ? `queued · ${t.ahead ?? 0} ahead` : t.state}</span>
            <span className="task-id">{t.id}</span>
          </span>
          <span className="task-goal">{t.task.replace(/^Goal:\s*/, '')}</span>
          {t.step && <span className="task-step">{t.step}</span>}
        </button>
      ))}
    </aside>
  )
}
