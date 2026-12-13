// The Reminders tab: things to do at a time. A heavy reminder keeps coming back (a notification and the reminder window on top
// of everything) every few minutes until it is marked done; a light one notifies once. Added by hand or by the Assistant.
import { addDays, dateTimeToDate, isActiveReminder, LOCALE, nowLocal, REPEATS, todayStr } from '/lib/core.mjs'
import { html, raw, toString } from './html.js'

let ctx = null // { S, api, reload, toast, attempt, confirmBox, openModal, closeModal }
const $ = (sel, root = document) => root.querySelector(sel)
const dayFmt = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' })
const dayYearFmt = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })

/** "Today 09:00", "Tomorrow 18:30", "Fri 12 Dec 09:00". */
export function whenText(dt) {
  const day = dt.slice(0, 10)
  const t = todayStr()
  const d = day === t ? 'Today' : day === addDays(t, 1) ? 'Tomorrow' : day === addDays(t, -1) ? 'Yesterday' : (day.slice(0, 4) === t.slice(0, 4) ? dayFmt : dayYearFmt).format(dateTimeToDate(dt))
  return `${d} ${dt.slice(11)}`
}

const kindText = (r) => (r.heavy ? `heavy · every ${r.every} min until done` : 'one notification')
const subName = (id) => ctx.S.data.subs.find((s) => s.id === id)?.name

/** The waiting reminders as cards with Done / snooze buttons (also used on the Overview). */
export function activeCards(reminders, { compact = false } = {}) {
  const now = nowLocal()
  return html`${reminders.map((r) => {
    const snoozed = !r.done && r.due <= now && r.snoozedUntil && r.snoozedUntil > now
    return html`<div class="rem-card ${r.heavy ? 'heavy' : ''} ${snoozed ? 'snoozed' : ''}">
      <div class="rem-main">
        <div class="rem-title">⏰ ${r.title}</div>
        ${r.note && !compact ? html`<div class="rem-note">${r.note}</div>` : ''}
        <div class="rem-meta">${snoozed ? `snoozed until ${whenText(r.snoozedUntil)}` : `due ${whenText(r.due).toLowerCase()}`} · ${kindText(r)}${r.repeat !== 'none' ? ` · ${REPEATS[r.repeat]}` : ''}${r.subId && subName(r.subId) ? ` · ${subName(r.subId)}` : ''}</div>
      </div>
      <div class="rem-actions">
        <button class="primary" data-rem-done="${r.id}">Done</button>
        ${snoozed ? '' : html`<button data-rem-snooze="${r.id}" data-min="10">10 min</button><button data-rem-snooze="${r.id}" data-min="60">1 hour</button>`}
        ${compact ? '' : html`<button class="ghost" data-rem-edit="${r.id}">Edit</button>`}
      </div>
    </div>`
  })}`
}

/** Click handling for the cards (and the tab). */
export function wireReminderButtons(el, context) {
  ctx = context
  el.querySelectorAll('[data-rem-done]').forEach((b) => b.addEventListener('click', () => ctx.attempt(() => ctx.api.reminderDone(b.dataset.remDone), 'Done').then(ctx.reload)))
  el.querySelectorAll('[data-rem-snooze]').forEach((b) =>
    b.addEventListener('click', () => ctx.attempt(() => ctx.api.snoozeReminder(b.dataset.remSnooze, Number(b.dataset.min)), `Snoozed for ${b.dataset.min === '60' ? 'an hour' : `${b.dataset.min} minutes`}`).then(ctx.reload)),
  )
  el.querySelectorAll('[data-rem-edit]').forEach((b) => b.addEventListener('click', () => openReminderForm(ctx.S.data.reminders.find((r) => r.id === b.dataset.remEdit))))
}

export function viewReminders(el, context) {
  ctx = context
  const all = ctx.S.data.reminders ?? []
  const now = nowLocal()
  const waiting = all.filter((r) => !r.done && r.due <= now)
  const later = all.filter((r) => !r.done && r.due > now)
  const done = all.filter((r) => r.done).sort((a, b) => (a.doneAt < b.doneAt ? 1 : -1)).slice(0, 20)
  el.innerHTML = toString(html`
    <div class="page-head"><h1>Reminders</h1><span class="spacer"></span><button class="primary" data-rem-new>+ New reminder</button></div>
    <p class="muted" style="margin-top:-8px">A <b>heavy</b> reminder comes back every few minutes, as a notification and a reminder window on top of everything else, until you press Done (or snooze it). The app must be running on the computer (it is, in the tray). Nothing before ${String(ctx.S.data.settings.quietBefore ?? 8).padStart(2, '0')}:00 (Settings › Reminders). You can also ask the Assistant: "remind me to … on Friday at 18:00, and don't let me forget".</p>
    ${waiting.length ? html`<h2 class="rem-h">Now</h2><div class="rem-list">${activeCards(waiting)}</div>` : ''}
    <h2 class="rem-h">Coming up</h2>
    ${later.length
      ? html`<div class="card" style="padding:6px 8px"><table class="data rem-table"><tbody>${later.map(
          (r) => html`<tr class="pay-row" data-rem-edit="${r.id}">
            <td class="rem-when">${whenText(r.due)}</td>
            <td><b>${r.title}</b>${r.note ? html`<div class="note">${r.note}</div>` : ''}</td>
            <td class="rem-kind"><span class="badge ${r.heavy ? 'ending' : ''}">${r.heavy ? `heavy · ${r.every} min` : 'once'}</span></td>
            <td class="rem-rep muted">${r.repeat !== 'none' ? REPEATS[r.repeat] : ''}</td>
          </tr>`,
        )}</tbody></table></div>`
      : html`<div class="card muted">${all.length ? 'Nothing else scheduled.' : 'No reminders yet.'}</div>`}
    ${done.length
      ? html`<details class="rem-done"><summary>Done (${done.length}${all.filter((r) => r.done).length > 20 ? '+' : ''})</summary>
          <div class="card" style="padding:6px 8px"><table class="data"><tbody>${done.map(
            (r) => html`<tr><td class="rem-when muted">${whenText(r.doneAt ?? r.due)}</td><td>${r.title}</td><td class="acts" style="text-align:right"><button class="ghost small" data-rem-reopen="${r.id}">Reopen</button><button class="ghost small" data-rem-del="${r.id}">Delete</button></td></tr>`,
          )}</tbody></table></div></details>`
      : ''}`)
  wireReminderButtons(el, ctx)
  $('[data-rem-new]', el).addEventListener('click', () => openReminderForm())
  el.querySelectorAll('[data-rem-reopen]').forEach((b) => b.addEventListener('click', () => ctx.attempt(() => ctx.api.reopenReminder(b.dataset.remReopen), 'Reopened').then(ctx.reload)))
  el.querySelectorAll('[data-rem-del]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (await ctx.confirmBox({ title: 'Delete this reminder?', text: all.find((r) => r.id === b.dataset.remDel)?.title ?? '', ok: 'Delete', danger: true })) ctx.attempt(() => ctx.api.deleteReminder(b.dataset.remDel), 'Deleted').then(ctx.reload)
    }),
  )
}

export function openReminderForm(r = null, context = ctx) {
  ctx = context
  const isNew = !r
  const soon = (() => {
    const d = new Date(Date.now() + 60 * 60000)
    return nowLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0))
  })()
  const v = r ?? { title: '', note: '', due: soon, every: 5, repeat: 'none', heavy: true, subId: null }
  const subs = ctx.S.data.subs.slice().sort((a, b) => a.name.localeCompare(b.name))
  const m = ctx.openModal(html`
    <header><h2>${isNew ? 'New reminder' : 'Reminder'}</h2>${r?.source === 'assistant' ? html`<span class="badge">set by the Assistant</span>` : ''}</header>
    <div class="body"><form class="form" id="remForm" autocomplete="off">
      <label class="full">What<input name="title" value="${v.title}" placeholder="Cancel a trial before it renews, pay the rent…" /></label>
      <label>Date<input name="date" type="date" value="${v.due.slice(0, 10)}" /></label>
      <label>Time<input name="time" type="time" value="${v.due.slice(11)}" /></label>
      <label class="inline full"><input type="checkbox" name="heavy" ${v.heavy ? raw('checked') : ''} /> Heavy: keep reminding me until I press Done</label>
      <label id="remEvery"><span>Remind again every <span class="faint">(minutes)</span></span><input name="every" type="number" min="1" max="240" value="${v.every}" /></label>
      <label>Repeat<select name="repeat">${Object.entries(REPEATS).map(([k, l]) => html`<option value="${k}" ${k === v.repeat ? raw('selected') : ''}>${l}</option>`)}</select></label>
      <label class="full">About a subscription <span class="faint">(optional)</span><select name="subId"><option value="">—</option>${subs.map((s) => html`<option value="${s.id}" ${s.id === v.subId ? raw('selected') : ''}>${s.name}</option>`)}</select></label>
      <label class="full">Note<textarea name="note" placeholder="Details, a link, what exactly to do…">${v.note}</textarea></label>
      <div class="error-line hidden" id="remErr" style="grid-column:1/-1"></div>
    </form></div>
    <footer>${isNew ? '' : html`<button class="danger" data-act="delete">Delete</button>`}<span class="spacer"></span><button data-close>${isNew ? 'Cancel' : 'Close'}</button><button class="primary" data-save>${isNew ? 'Add' : 'Save'}</button></footer>`)
  const form = $('#remForm', m)
  const F = (n) => form.elements.namedItem(n)
  const toggle = () => $('#remEvery', m).classList.toggle('hidden', !F('heavy').checked)
  F('heavy').addEventListener('change', toggle)
  toggle()
  const save = async () => {
    try {
      await ctx.api.saveReminder({ id: r?.id, title: F('title').value, note: F('note').value, due: `${F('date').value}T${F('time').value || '09:00'}`, heavy: F('heavy').checked, every: F('every').value, repeat: F('repeat').value, subId: F('subId').value || null })
      ctx.closeModal()
      ctx.toast(isNew ? 'Reminder set' : 'Saved')
      ctx.reload()
    } catch (err) {
      const e = $('#remErr', m)
      e.textContent = err.message
      e.classList.remove('hidden')
    }
  }
  $('[data-save]', m).onclick = save
  form.addEventListener('submit', (e) => (e.preventDefault(), save()))
  $('[data-close]', m).onclick = ctx.closeModal
  $('[data-act=delete]', m)?.addEventListener('click', async () => {
    if (!(await ctx.confirmBox({ title: 'Delete this reminder?', text: r.title, ok: 'Delete', no: 'Back', danger: true }))) return openReminderForm(r)
    if (await ctx.attempt(() => ctx.api.deleteReminder(r.id), 'Deleted')) ctx.reload()
  })
}

export { isActiveReminder }
