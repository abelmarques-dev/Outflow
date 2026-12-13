// The reminder window: always on top at the bottom right, showing every reminder that is due. It comes back every few minutes
// (main.mjs) until each one is done or snoozed.
import { addDays, dateTimeToDate, isActiveReminder, LOCALE, nowLocal, todayStr } from '/lib/core.mjs'
import { html, toString } from './html.js'

const api = window.subs
const list = document.getElementById('nagList')
const timeFmt = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' })

function dueText(due) {
  const day = due.slice(0, 10)
  const t = todayStr()
  const date = day === t ? 'today' : day === addDays(t, -1) ? 'yesterday' : timeFmt.format(dateTimeToDate(due))
  return `due ${date} at ${due.slice(11)}`
}

async function draw() {
  let data
  try {
    data = await api.state()
  } catch {
    return
  }
  const now = nowLocal()
  const active = (data.reminders ?? []).filter((r) => isActiveReminder(r, now))
  if (!active.length) {
    list.innerHTML = '<p class="muted" style="padding:0 16px">Nothing waiting.</p>'
    api.nagHide().catch(() => {})
    return
  }
  list.innerHTML = toString(
    html`${active.map(
      (r) => html`<div class="nag-item ${r.heavy ? 'heavy' : ''}">
        <div class="nag-title">${r.title}</div>
        ${r.note ? html`<div class="nag-note">${r.note}</div>` : ''}
        <div class="nag-meta">${dueText(r.due)}${r.heavy ? ` · again every ${r.every} min until done` : ''}</div>
        <div class="nag-actions">
          <button class="primary" data-done="${r.id}">Done</button>
          <button data-snooze="${r.id}" data-min="10">10 min</button>
          <button data-snooze="${r.id}" data-min="60">1 hour</button>
          <button data-snooze="${r.id}" data-tomorrow="1">Tomorrow</button>
        </div>
      </div>`,
    )}`,
  )
  requestAnimationFrame(() => api.nagFit(document.body.scrollHeight + 2).catch(() => {}))
}

document.addEventListener('click', async (e) => {
  const done = e.target.closest('[data-done]')
  const snooze = e.target.closest('[data-snooze]')
  try {
    if (done) await api.reminderDone(done.dataset.done)
    else if (snooze?.dataset.tomorrow) {
      const r = (await api.state()).reminders.find((x) => x.id === snooze.dataset.snooze)
      await api.snoozeReminder(snooze.dataset.snooze, null, `${addDays(todayStr(), 1)}T${r?.due.slice(11) ?? '09:00'}`)
    } else if (snooze) await api.snoozeReminder(snooze.dataset.snooze, Number(snooze.dataset.min))
    else return
  } catch (err) {
    alert(err.message)
  }
  draw()
})
document.getElementById('nagHide').addEventListener('click', () => api.nagHide())
document.getElementById('nagOpen').addEventListener('click', () => api.nagOpen())
api.on('data:changed', draw)
draw()
