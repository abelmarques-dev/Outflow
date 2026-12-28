// The window: Overview, Subscriptions, Calendar, Payments and Settings. Every change goes to the main process (window.subs),
// which saves it and answers; the page then redraws from the fresh data.
import * as core from '/lib/core.mjs'
import { addDays, addMonths, chargeInMain, convert, cycleLabel, cycleShort, daysBetween, isCounted, LOCALE, monthKey, monthStart, money, nextCharge, perMonth, stateOf, todayStr, upcomingBetween, whenLabel } from '/lib/core.mjs'
import { barList, hideTip, stackedColumns } from './charts.js'
import { esc, html, raw, toString } from './html.js'
import { onChatEvent, viewChat } from './chat.js'
import { openPurchaseForm, viewPurchases } from './purchases.js'
import { viewSpending } from './spending.js'
import { activeCards, viewReminders, wireReminderButtons } from './reminders.js'
import { nowLocal } from '/lib/core.mjs'

import { api, isWeb, ready } from './api.js'
const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]

const remember = (k, v) => {
  try {
    localStorage.setItem(k, v)
  } catch {}
}
const recall = (k, fallback) => {
  try {
    return localStorage.getItem(k) ?? fallback
  } catch {
    return fallback
  }
}

const S = {
  data: null,
  view: recall('view', 'overview'),
  search: '',
  filter: 'current',
  sort: recall('sort', 'next'),
  calMonth: null,
  payYear: String(new Date().getFullYear()),
  paySub: '',
  chartTable: recall('chartTable', 'chart'),
  cleanup: [],
}

// Avatar colours (decoration only: they never carry meaning in a chart).
const COLORS = core.AVATAR_COLORS
const CATEGORIES = ['Streaming', 'Music', 'Gaming', 'Software', 'AI', 'Cloud & storage', 'News & reading', 'Education', 'Fitness & health', 'Phone & internet', 'Utilities', 'Shopping', 'Other']
const PRESETS = [
  ['Netflix', 'Streaming'], ['Disney+', 'Streaming'], ['Prime Video', 'Streaming'], ['Amazon Prime', 'Shopping'], ['HBO Max', 'Streaming'], ['Crunchyroll', 'Streaming'],
  ['YouTube Premium', 'Streaming'], ['Spotify', 'Music'], ['Apple Music', 'Music'], ['Xbox Game Pass', 'Gaming'], ['PlayStation Plus', 'Gaming'], ['Nintendo Switch Online', 'Gaming'],
  ['Discord Nitro', 'Gaming'], ['Claude', 'AI'], ['ChatGPT Plus', 'AI'], ['GitHub Copilot', 'Software'], ['Microsoft 365', 'Software'], ['Adobe Creative Cloud', 'Software'],
  ['Google One', 'Cloud & storage'], ['iCloud+', 'Cloud & storage'], ['Dropbox', 'Cloud & storage'], ['Patreon', 'Other'], ['Duolingo', 'Education'], ['Gym', 'Fitness & health'],
]

const main = () => S.data.settings.mainCurrency
const today = () => todayStr()
const toMain = (amount, cur) => convert(amount, cur, main(), S.data.rates)
const m$ = (n, opts) => money(n, main(), opts)
const subById = (id) => S.data.subs.find((s) => s.id === id)
// New subscriptions get the least-used colour when saved; this hash only covers ones without (FNV-1a over the name).
const colorOf = (sub) => sub?.color || COLORS[[...(sub?.name ?? '?')].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261) % COLORS.length]
const dayFmt = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' })
const dayYearFmt = new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' })
const asDate = (d) => {
  const [y, m, dd] = d.split('-').map(Number)
  return new Date(y, m - 1, dd)
}
const dayLabel = (d) => (d.slice(0, 4) === today().slice(0, 4) ? dayFmt.format(asDate(d)) : dayYearFmt.format(asDate(d)))
const monthName = (key, style = 'long') => new Intl.DateTimeFormat(LOCALE, { month: style, ...(style === 'long' ? { year: 'numeric' } : {}) }).format(asDate(`${key}-01`))
const compact = (n) => (n >= 10000 ? `${Math.round(n / 1000)}K` : n >= 1000 ? `${(n / 1000).toFixed(n % 1000 ? 1 : 0)}K` : String(Math.round(n)))
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function avatar(sub, small = false) {
  const letter = [...(sub?.name ?? '?').trim()][0]?.toUpperCase() ?? '?'
  return html`<span class="avatar ${small ? 'sm' : ''}" style="background:${raw(colorOf(sub))}">${letter}</span>`
}

const STATE_LABEL = { active: 'Active', trial: 'Free trial', paused: 'Paused', ending: 'Cancelled', ended: 'Ended' }
function badge(sub) {
  const st = stateOf(sub, today())
  const extra = st === 'ending' ? ` · until ${dayLabel(sub.until)}` : st === 'trial' ? ` · until ${dayLabel(sub.since)}` : ''
  return html`<span class="badge ${st}">${STATE_LABEL[st]}${extra}</span>`
}

/** "€12.99 / month", plus the main-currency amount when it differs. */
function priceText(sub) {
  return `${money(sub.price, sub.currency)} ${cycleShort(sub)}`
}

// ---------- toast, confirm, modal ----------

let toastTimer
function toast(text, bad = false) {
  const t = $('#toast')
  t.textContent = text
  t.className = `toast${bad ? ' bad' : ''}`
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.add('hidden'), bad ? 6000 : 2600)
}

async function attempt(fn, done) {
  try {
    const r = await fn()
    if (done) toast(done)
    return r ?? true
  } catch (err) {
    toast(err.message, true)
    return false
  }
}

function openModal(tpl, { narrow = false } = {}) {
  hideTip()
  const m = $('#modal')
  m.innerHTML = `<div class="dialog ${narrow ? 'narrow' : ''}" role="dialog" aria-modal="true">${toString(tpl)}</div>`
  m.classList.remove('hidden')
  const first = $('input:not([type=hidden]), select, textarea', m)
  setTimeout(() => first?.focus(), 30)
  return m
}
function closeModal() {
  $('#modal').classList.add('hidden')
  $('#modal').innerHTML = ''
}
$('#modal').addEventListener('mousedown', (e) => {
  if (e.target.id === 'modal') closeModal()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal()
})

function confirmBox({ title, text, ok = 'OK', no = 'Cancel', danger = false, extra = '' }) {
  return new Promise((resolve) => {
    const m = openModal(
      html`<header><h2>${title}</h2></header>
        <div class="body"><p style="margin:0 0 6px">${text}</p>${raw(extra)}</div>
        <footer><span class="spacer"></span><button data-no>${no}</button><button class="${danger ? 'danger' : 'primary'}" data-yes>${ok}</button></footer>`,
      { narrow: true },
    )
    $('[data-no]', m).onclick = () => (closeModal(), resolve(false))
    $('[data-yes]', m).onclick = () => {
      const checks = Object.fromEntries($$('input[type=checkbox][name]', m).map((c) => [c.name, c.checked]))
      const inputs = Object.fromEntries($$('input[type=date][name]', m).map((c) => [c.name, c.value]))
      closeModal()
      resolve({ ...checks, ...inputs })
    }
    setTimeout(() => $('[data-yes]', m).focus(), 40)
  })
}

// ---------- data ----------

async function reload() {
  try {
    S.data = await api.state()
  } catch (err) {
    toast(err.message, true)
    return
  }
  render()
}

function render() {
  hideTip()
  for (const fn of S.cleanup) fn()
  S.cleanup = []
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view))
  // On the phone, Calendar, Payments and Settings sit behind "More": it lights up when one of them is open.
  $('#navMore').classList.toggle('active', ['calendar', 'history', 'settings'].includes(S.view))
  $('#morePanel').innerHTML = $$('#nav .more-item').map((b) => b.outerHTML).join('')
  const waitingCount = (S.data.reminders ?? []).filter((r) => !r.done && r.due <= nowLocal()).length
  $('#remCount').textContent = waitingCount
  $('#remCount').classList.toggle('hidden', !waitingCount)
  const el = $('#main')
  const views = { overview: viewOverview, chat: (e) => viewChat(e, chatContext), subs: viewSubs, purchases: (e) => viewPurchases(e, purchasesContext), spending: (e) => viewSpending(e, spendingContext), reminders: (e) => viewReminders(e, remindersContext), calendar: viewCalendar, history: viewHistory, settings: viewSettings }
  el.classList.remove('chat-mode')
  const scroll = el.scrollTop
  ;(views[S.view] ?? viewOverview)(el)
  el.scrollTop = scroll
  const r = S.data.rates
  $('#sideFoot').innerHTML = toString(
    html`${S.data.subs.filter((s) => isCounted(s, today())).length} charging · ${m$(monthly().total)} a month<br />${r ? `Rates of ${dayLabel(r.date)}` : 'No exchange rates yet'}`,
  )
}

/** Sum per month (in the main currency) of everything still charging; subscriptions whose rate is missing are listed apart. */
function monthly(subs = S.data.subs) {
  let total = 0
  const missing = []
  for (const s of subs) {
    if (!isCounted(s, today())) continue
    const v = toMain(perMonth(s), s.currency)
    if (v === null) missing.push(s)
    else total += v
  }
  return { total, missing }
}

/** Every charge still to come in [from, to] (inclusive), sorted. */
function upcoming(from, to) {
  const out = []
  for (const sub of S.data.subs) for (const date of upcomingBetween(sub, from, to)) out.push({ sub, date, inMain: toMain(sub.price, sub.currency) })
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.sub.name.localeCompare(b.sub.name)))
}

const paidIn = (from, to) => S.data.charges.filter((c) => c.date >= from && c.date <= to).reduce((n, c) => n + (chargeInMain(c, main(), S.data.rates) ?? 0), 0)

// ---------- Overview ----------

function viewOverview(el) {
  const d = S.data
  if (!d.subs.length) {
    el.innerHTML = toString(html`<div class="empty">
      <img class="big" src="/build/icon.png" alt="" />
      <h2>Track what your subscriptions really cost</h2>
      <p>Add each monthly or yearly subscription once. The app adds up what they cost a month and a year, logs every payment as it comes due, and reminds you a few days before each one, from the tray, even with this window closed.</p>
      <p><button class="primary" data-action="add">+ Add your first subscription</button></p>
    </div>`)
    return
  }
  const t = today()
  const { total, missing } = monthly()
  const counted = d.subs.filter((s) => isCounted(s, t))
  const next30 = upcoming(t, addDays(t, 29))
  const next30Total = next30.reduce((n, u) => n + (u.inMain ?? 0), 0)
  const mStart = monthStart(t)
  const paidMonth = paidIn(mStart, t)
  const restMonth = upcoming(addDays(t, 1), addDays(addMonths(mStart, 1), -1)).reduce((n, u) => n + (u.inMain ?? 0), 0)
  const year = t.slice(0, 4)
  const paidYear = paidIn(`${year}-01-01`, t)
  const waitingReminders = (d.reminders ?? []).filter((r) => !r.done && r.due <= nowLocal())
  const hasBuys = (d.purchases ?? []).length > 0
  const boughtIn = (from, to) => (d.purchases ?? []).filter((x) => x.date >= from && x.date <= to).reduce((n, x) => n + (chargeInMain(x, main(), d.rates) ?? 0), 0)
  const boughtYear = (d.purchases ?? []).filter((x) => x.date.startsWith(year)).reduce((n, x) => n + (chargeInMain(x, main(), d.rates) ?? 0), 0)
  const restYear = upcoming(addDays(t, 1), `${year}-12-31`).reduce((n, u) => n + (u.inMain ?? 0), 0)
  const budget = d.settings.budget
  const pct = budget ? total / budget : 0
  const trials = counted.filter((s) => stateOf(s, t) === 'trial')

  el.innerHTML = toString(html`
    <div class="page-head"><h1>Overview</h1><span class="spacer"></span><span class="muted">${dayYearFmt.format(new Date())}</span></div>
    ${waitingReminders.length ? html`<div class="rem-list" id="ovRem">${activeCards(waitingReminders, { compact: true })}</div>` : ''}
    ${missing.length ? html`<div class="warnbar">No exchange rate yet for ${missing.map((s) => s.currency).filter((c, i, a) => a.indexOf(c) === i).join(', ')}: ${missing.map((s) => s.name).join(', ')} ${missing.length === 1 ? 'is' : 'are'} left out of the totals. Settings › Exchange rates › Refresh.</div>` : ''}
    <div class="kpis">
      <div class="card hero">
        <div class="label">Subscriptions cost you</div>
        <div class="value">${m$(total)} <small>a month</small></div>
        <div class="muted">${m$(total * 12, { whole: true })} a year · ${plural(counted.length, 'subscription')} charging${trials.length ? ` (${trials.length} on a free trial)` : ''}</div>
        ${budget
          ? html`<div class="meter ${pct > 1 ? 'over' : pct > 0.9 ? 'near' : ''}" role="meter" aria-valuenow="${Math.round(pct * 100)}" aria-valuemin="0" aria-valuemax="100" aria-label="Budget used"><div style="width:${Math.min(100, pct * 100)}%"></div></div>
              <div class="muted" style="font-size:12.5px">${pct > 1 ? `${m$(total - budget)} over` : `${m$(budget - total)} under`} your ${m$(budget, { whole: true })} monthly budget (${Math.round(pct * 100)}%)</div>`
          : ''}
      </div>
      <div class="card tile"><div class="label">Next 30 days</div><div class="value">${m$(next30Total)}</div><div class="sub">${plural(next30.length, 'payment')}</div></div>
      <div class="card tile"><div class="label">${monthName(monthKey(t))}</div><div class="value">${m$(paidMonth)}</div><div class="sub">paid so far · ${m$(restMonth)} still to come</div></div>
      <div class="card tile tile-link" data-goto="spending" title="Open Spending"><div class="label">Spent in ${year} <span class="faint">›</span></div><div class="value">${m$(paidYear + boughtYear, { whole: true })}</div>
        ${boughtYear
          ? html`<div class="share" aria-hidden="true"><div style="width:${Math.round((paidYear / (paidYear + boughtYear || 1)) * 100)}%;background:var(--series)"></div><div style="flex:1;background:var(--series-2)"></div></div>
            <div class="sub">${m$(paidYear, { whole: true })} subscriptions · ${m$(boughtYear, { whole: true })} purchases · about ${m$(paidYear + boughtYear + restYear, { whole: true })} by the end of the year</div>`
          : html`<div class="sub">on subscriptions · about ${m$(paidYear + restYear, { whole: true })} by the end of the year</div>`}</div>
    </div>
    <div class="card" style="margin-bottom:16px">
      <h2>Spending per month
        <span class="legend" style="margin-left:14px"><span><i style="background:var(--series)"></i>Subscriptions</span>${hasBuys ? html`<span><i style="background:var(--series-2)"></i>Purchases</span>` : ''}<span><i style="background:var(--series-soft)"></i>Subscriptions to come</span></span>
        <span class="spacer"></span>
        <span class="seg"><button data-ct="chart" class="${S.chartTable === 'chart' ? 'on' : ''}">Chart</button><button data-ct="table" class="${S.chartTable === 'table' ? 'on' : ''}">Table</button></span>
      </h2>
      <div id="monthChart" class="chart"></div>
    </div>
    <div class="two">
      <div class="card">
        <h2>Coming up<span class="spacer"></span><button class="ghost small" data-goto="calendar">Calendar</button></h2>
        ${next30.length ? upcomingList(next30.slice(0, 12)) : html`<p class="muted">Nothing charges in the next 30 days.</p>`}
        ${next30.length > 12 ? html`<p class="muted" style="margin:8px 6px 0">…and ${next30.length - 12} more in the calendar.</p>` : ''}
      </div>
      <div class="card">
        <h2>Per month, by category</h2>
        <div id="catChart"></div>
      </div>
    </div>`)

  // Category bars
  const cats = new Map()
  for (const s of counted) {
    const v = toMain(perMonth(s), s.currency)
    if (v === null) continue
    const c = cats.get(s.category) ?? { value: 0, subs: [] }
    c.value += v
    c.subs.push([s.name, v])
    cats.set(s.category, c)
  }
  const catRows = [...cats.entries()]
    .sort((a, b) => b[1].value - a[1].value)
    .map(([name, c]) => ({
      label: name,
      sub: plural(c.subs.length, 'subscription'),
      value: c.value,
      tip: `<b>${esc(name)}</b>${c.subs
        .sort((a, b) => b[1] - a[1])
        .map(([n, v]) => `<div class="row"><span>${esc(n)}</span><span class="num">${esc(m$(v))}</span></div>`)
        .join('')}<div class="row muted"><span>${esc(m$(c.value * 12, { whole: true }))} a year</span></div>`,
    }))
  if ($('#ovRem')) wireReminderButtons($('#ovRem'), remindersContext)
  if (catRows.length) barList($('#catChart'), catRows, { fmt: (v) => m$(v) })
  else $('#catChart').innerHTML = '<p class="muted">Nothing charging right now.</p>'

  // Month columns: the last 12 months and the next 6.
  const months = []
  for (let i = -11; i <= 6; i++) {
    const start = addMonths(mStart, i)
    const end = addDays(addMonths(start, 1), -1)
    const key = monthKey(start)
    const current = i === 0
    const paid = i <= 0 ? paidIn(start, end > t ? t : end) : 0
    const bought = i <= 0 ? boughtIn(start, end > t ? t : end) : 0
    const expected = i >= 0 ? upcoming(i === 0 ? addDays(t, 1) : start, end).reduce((n, u) => n + (u.inMain ?? 0), 0) : 0
    const label = monthName(key, 'short') + (key.endsWith('-01') || i === -11 ? ` ’${key.slice(2, 4)}` : '')
    months.push({ key, label, long: monthName(key) + (current ? ' (this month)' : ''), current, future: i > 0, values: { paid, bought, expected } })
  }
  const box = $('#monthChart')
  if (S.chartTable === 'table') {
    box.innerHTML = toString(html`<table class="data"><thead><tr><th>Month</th><th class="num">Subscriptions</th>${hasBuys ? html`<th class="num">Purchases</th>` : ''}<th class="num">Subscriptions to come</th><th class="num">Total</th></tr></thead><tbody>
      ${months.map((mo) => html`<tr><td>${mo.long}</td><td class="num">${mo.future ? '' : m$(mo.values.paid)}</td>${hasBuys ? html`<td class="num">${mo.future ? '' : m$(mo.values.bought)}</td>` : ''}<td class="num">${mo.values.expected ? m$(mo.values.expected) : ''}</td><td class="num">${m$(mo.values.paid + mo.values.bought + mo.values.expected)}</td></tr>`)}
    </tbody></table>`)
  } else
    S.cleanup.push(
      stackedColumns(box, months, {
        series: [
          { key: 'paid', label: 'Subscriptions', color: 'var(--series)' },
          ...(hasBuys ? [{ key: 'bought', label: 'Purchases', color: 'var(--series-2)' }] : []),
          { key: 'expected', label: 'Subscriptions to come', color: 'var(--series-soft)' },
        ],
        fmt: (v) => m$(v),
        fmtAxis: (v) => `${money(0, main(), { whole: true }).replace(/[\d\s.,]/g, '')}${compact(v)}`,
      }),
    )
}

function upcomingList(items) {
  const t = today()
  const groups = [
    ['Today', (n) => n === 0],
    ['Tomorrow', (n) => n === 1],
    ['This week', (n) => n >= 2 && n <= 7],
    ['Later', (n) => n > 7],
  ]
  return html`<ul class="upcoming">
    ${groups.map(([label, test]) => {
      const list = items.filter((u) => test(daysBetween(t, u.date)))
      if (!list.length) return ''
      return html`<li class="group-label" style="cursor:default;display:block">${label}</li>
        ${list.map((u) => {
          const n = daysBetween(t, u.date)
          const st = stateOf(u.sub, t)
          return html`<li data-sub="${u.sub.id}">
            ${avatar(u.sub)}
            <div><div><b>${u.sub.name}</b> ${st === 'trial' ? html`<span class="badge trial">trial ends</span>` : ''}</div>
              <div class="when"><b>${dayLabel(u.date)}</b> · ${whenLabel(n)}${u.sub.payment ? ` · ${u.sub.payment}` : ''}</div></div>
            <div class="amt num">${money(u.sub.price, u.sub.currency)}${u.sub.currency !== main() && u.inMain !== null ? html`<small>≈ ${m$(u.inMain)}</small>` : ''}</div>
          </li>`
        })}`
    })}
  </ul>`
}

// ---------- Subscriptions ----------

function viewSubs(el) {
  const t = today()
  const q = S.search.trim().toLowerCase()
  const inFilter = (s) => {
    const st = stateOf(s, t)
    if (S.filter === 'current') return st === 'active' || st === 'trial' || st === 'ending'
    if (S.filter === 'paused') return st === 'paused'
    if (S.filter === 'ended') return st === 'ended'
    return true
  }
  const list = S.data.subs.filter(inFilter).filter((s) => !q || `${s.name} ${s.category} ${s.payment} ${s.notes}`.toLowerCase().includes(q))
  const sorters = {
    next: (a, b) => (nextCharge(a, t) ?? '9999') .localeCompare(nextCharge(b, t) ?? '9999') || a.name.localeCompare(b.name),
    cost: (a, b) => (toMain(perMonth(b), b.currency) ?? 0) - (toMain(perMonth(a), a.currency) ?? 0),
    name: (a, b) => a.name.localeCompare(b.name),
    category: (a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name),
  }
  list.sort(sorters[S.sort] ?? sorters.next)
  const count = (f) => S.data.subs.filter((s) => {
    const st = stateOf(s, t)
    return f === 'current' ? ['active', 'trial', 'ending'].includes(st) : f === 'all' ? true : st === f
  }).length
  const { total } = monthly(list)

  el.innerHTML = toString(html`
    <div class="page-head"><h1>Subscriptions</h1><span class="spacer"></span><button class="primary" data-action="add">+ Add subscription</button></div>
    <div class="toolbar">
      <input type="search" id="search" placeholder="Search name, category, card…" value="${S.search}" />
      <span class="seg">${[['current', 'Current'], ['paused', 'Paused'], ['ended', 'Ended'], ['all', 'All']].map(([k, l]) => html`<button data-filter="${k}" class="${S.filter === k ? 'on' : ''}">${l} (${count(k)})</button>`)}</span>
      <span class="spacer"></span>
      <label class="muted">Sort <select id="sort">${[['next', 'Next payment'], ['cost', 'Cost per month'], ['name', 'Name'], ['category', 'Category']].map(([k, l]) => html`<option value="${k}" ${S.sort === k ? raw('selected') : ''}>${l}</option>`)}</select></label>
    </div>
    <div class="card" style="padding:6px 8px">
      ${list.length
        ? html`<table class="subs-table">
          <thead><tr><th>Subscription</th><th class="num">Price</th><th class="num">Per month</th><th>Next payment</th><th>Paid with</th><th>Status</th></tr></thead>
          <tbody>${list.map((s) => {
            const nx = nextCharge(s, t)
            const pm = toMain(perMonth(s), s.currency)
            return html`<tr data-sub="${s.id}" class="${isCounted(s, t) ? '' : 'dim'}">
              <td><div class="name">${avatar(s)}<div><b>${s.name}</b><span>${s.category}</span></div></div></td>
              <td class="num">${priceText(s)}</td>
              <td class="num">${pm === null ? '—' : m$(pm)}</td>
              <td>${nx ? html`${dayLabel(nx)} <span class="muted">· ${whenLabel(daysBetween(t, nx))}</span>` : html`<span class="faint">—</span>`}</td>
              <td>${s.payment || html`<span class="faint">—</span>`}</td>
              <td>${badge(s)}</td>
            </tr>`
          })}</tbody>
          <tfoot><tr><td>${plural(list.length, 'subscription')}</td><td></td><td class="num">${m$(total)}</td><td colspan="3" class="muted" style="font-weight:400">${m$(total * 12, { whole: true })} a year (only those still charging)</td></tr></tfoot>
        </table>`
        : html`<p class="muted" style="padding:14px">${S.data.subs.length ? 'Nothing matches.' : 'No subscriptions yet.'}</p>`}
    </div>`)
  const search = $('#search')
  search.addEventListener('input', () => {
    S.search = search.value
    const pos = search.selectionStart
    render()
    const again = $('#search')
    again.focus()
    again.setSelectionRange(pos, pos)
  })
  $('#sort').addEventListener('change', (e) => {
    S.sort = e.target.value
    remember('sort', S.sort)
    render()
  })
}

// ---------- Calendar ----------

function viewCalendar(el) {
  const t = today()
  const start = S.calMonth ?? monthStart(t)
  const end = addDays(addMonths(start, 1), -1)
  const dow = (asDate(start).getDay() + 6) % 7 // Monday first
  const gridStart = addDays(start, -dow)
  const weeks = Math.ceil((dow + daysBetween(start, end) + 1) / 7)
  const gridEnd = addDays(gridStart, weeks * 7 - 1)
  const byDay = new Map()
  const put = (d, item) => (byDay.get(d) ?? byDay.set(d, []).get(d)).push(item)
  for (const c of S.data.charges) if (c.date >= gridStart && c.date <= gridEnd) put(c.date, { name: c.name, sub: subById(c.subId) ?? { name: c.name }, amount: c.amount, currency: c.currency, paid: true })
  const from = addDays(t, 1) > gridStart ? addDays(t, 1) : gridStart
  if (from <= gridEnd) for (const u of upcoming(from, gridEnd)) put(u.date, { name: u.sub.name, sub: u.sub, amount: u.sub.price, currency: u.sub.currency, paid: false })
  const paid = paidIn(start, end < t ? end : t)
  const expected = (addDays(t, 1) <= end ? upcoming(addDays(t, 1) > start ? addDays(t, 1) : start, end) : []).reduce((n, u) => n + (u.inMain ?? 0), 0)

  const days = []
  for (let i = 0; i < weeks * 7; i++) days.push(addDays(gridStart, i))
  el.innerHTML = toString(html`
    <div class="page-head"><h1>Calendar</h1></div>
    <div class="cal-head">
      <button data-cal="-1" aria-label="Previous month">‹</button>
      <h2>${monthName(monthKey(start))}</h2>
      <button data-cal="1" aria-label="Next month">›</button>
      <button class="ghost" data-cal="0">Today</button>
      <span class="spacer"></span>
      <span class="legend"><span><i style="background:var(--panel-2);border:1px solid var(--axis)"></i>Paid</span><span><i style="border:1px dashed var(--axis)"></i>Expected</span></span>
      <span style="margin-left:16px">${paid ? html`Paid <b>${m$(paid)}</b>` : ''}${paid && expected ? ' · ' : ''}${expected ? html`Expected <b>${m$(expected)}</b>` : ''}${!paid && !expected ? html`<span class="muted">Nothing this month</span>` : ''}</span>
    </div>
    <div class="cal">
      ${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => html`<div class="dow">${d}</div>`)}
      ${days.map((d) => {
        const items = byDay.get(d) ?? []
        return html`<div class="day ${d < start || d > end ? 'out' : ''} ${d === t ? 'today' : ''}">
          <div class="n"><b>${Number(d.slice(8))}</b>${d === t ? html`<span>today</span>` : ''}</div>
          ${items.map((it) => html`<div class="chip ${it.paid ? '' : 'future'}" ${it.sub?.id ? raw(`data-sub="${esc(it.sub.id)}"`) : ''} title="${it.name}: ${money(it.amount, it.currency)}${it.paid ? ' (paid)' : ' (expected)'}">
            <span class="dot" style="background:${raw(colorOf(it.sub))}"></span><span class="nm">${it.name}</span><span class="num">${money(it.amount, it.currency, { whole: it.amount >= 100 })}</span></div>`)}
        </div>`
      })}
    </div>
    <div class="agenda card">
      ${(() => {
        // On a phone the grid only shows dots; the month's payments are listed under it.
        const inMonth = days.filter((d) => d >= start && d <= end && byDay.get(d)?.length)
        if (!inMonth.length) return html`<p class="muted" style="margin:0">Nothing this month.</p>`
        return inMonth.map(
          (d) => html`<div class="agenda-day ${d === t ? 'today' : ''}"><div class="agenda-date">${dayLabel(d)}${d === t ? ' · today' : ''}</div>
            ${byDay.get(d).map((it) => html`<div class="agenda-item" ${it.sub?.id ? raw(`data-sub="${esc(it.sub.id)}"`) : ''}>${avatar(it.sub, true)}<span class="nm">${it.name}</span><span class="${it.paid ? 'badge active' : 'badge'}">${it.paid ? 'paid' : 'expected'}</span><b class="num">${money(it.amount, it.currency)}</b></div>`)}
          </div>`,
        )
      })()}
    </div>`)
}

// ---------- Payments ----------

function viewHistory(el) {
  const d = S.data
  const years = [...new Set(d.charges.map((c) => c.date.slice(0, 4)))].sort().reverse()
  if (S.payYear !== 'all' && !years.includes(S.payYear)) S.payYear = years[0] ?? 'all'
  const list = d.charges.filter((c) => (S.payYear === 'all' || c.date.startsWith(S.payYear)) && (!S.paySub || c.subId === S.paySub)).slice().reverse()
  const total = list.reduce((n, c) => n + (chargeInMain(c, main(), d.rates) ?? 0), 0)
  const groups = new Map()
  for (const c of list) (groups.get(monthKey(c.date)) ?? groups.set(monthKey(c.date), []).get(monthKey(c.date))).push(c)
  const names = [...new Map(d.charges.map((c) => [c.subId, subById(c.subId)?.name ?? c.name])).entries()].sort((a, b) => a[1].localeCompare(b[1]))

  el.innerHTML = toString(html`
    <div class="page-head"><h1>Payments</h1><span class="spacer"></span>
      <button data-action="add-payment">+ Add a payment</button><button data-action="csv">Export CSV</button></div>
    <div class="toolbar">
      <select id="payYear"><option value="all">All years</option>${years.map((y) => html`<option ${S.payYear === y ? raw('selected') : ''}>${y}</option>`)}</select>
      <select id="paySub"><option value="">Every subscription</option>${names.map(([id, n]) => html`<option value="${id}" ${S.paySub === id ? raw('selected') : ''}>${n}</option>`)}</select>
      <span class="spacer"></span>
      <span>${plural(list.length, 'payment')} · <b>${m$(total)}</b></span>
    </div>
    <p class="muted" style="margin-top:-4px">Each payment is logged on its day from the subscription's price. If your bank charged something else (a price change, a currency fee), edit it here.</p>
    ${list.length ? '' : html`<div class="card muted">No payments yet. They appear here on the day each subscription charges.</div>`}
    ${[...groups.entries()].map(([key, cs]) => html`<div class="month-block card">
      <h3>${monthName(key)}<span>${m$(cs.reduce((n, c) => n + (chargeInMain(c, main(), d.rates) ?? 0), 0))}</span></h3>
      <table class="data"><tbody>${cs.map((c) => {
        const inMain = chargeInMain(c, main(), d.rates)
        const sub = subById(c.subId)
        return html`<tr class="pay-row" data-edit-charge="${c.id}">
          <td>${dayLabel(c.date)}</td>
          <td><span style="display:inline-flex;gap:8px;align-items:center">${avatar(sub ?? { name: c.name }, true)} ${c.name}</span>${c.auto ? '' : html` <span class="badge">${c.source === 'statement' ? 'from statement' : 'added by hand'}</span>`}${c.note ? html` <span class="note">· ${c.note}</span>` : ''}</td>
          <td class="num">${money(c.amount, c.currency)}${c.currency !== main() ? html` <span class="muted">≈ ${inMain === null ? '?' : m$(inMain)}</span>` : ''}</td>
          <td class="acts"><button class="ghost small" data-edit-charge="${c.id}">Edit</button><button class="ghost small" data-del-charge="${c.id}">Remove</button></td>
        </tr>`
      })}</tbody></table>
    </div>`)}`)
  $('#payYear').addEventListener('change', (e) => ((S.payYear = e.target.value), render()))
  $('#paySub').addEventListener('change', (e) => ((S.paySub = e.target.value), render()))
}

function editCharge(id) {
  const c = S.data.charges.find((x) => x.id === id)
  if (!c) return
  const other = c.currency !== main()
  const m = openModal(
    html`<header><h2>Edit payment</h2><span class="muted">${c.name}</span></header>
    <div class="body"><div class="form">
      <label>Date<input type="date" name="date" value="${c.date}" /></label>
      <label>Amount (${c.currency})<input type="number" step="0.01" min="0" name="amount" value="${c.amount}" /></label>
      ${other ? html`<label class="full">Charged in ${main()} (from your bank statement; empty = convert)<input type="number" step="0.01" min="0" name="main" value="${c.edited && c.main !== null ? c.main : ''}" placeholder="${(chargeInMain(c, main(), S.data.rates) ?? 0).toFixed(2)}" /></label>` : ''}
      <label class="full">Note<input name="note" value="${c.note ?? ''}" placeholder="optional" /></label>
    </div></div>
    <footer><button class="danger" data-remove>Remove</button><span class="spacer"></span><button data-close>Cancel</button><button class="primary" data-save>Save</button></footer>`,
    { narrow: true },
  )
  $('[data-close]', m).onclick = closeModal
  $('[data-remove]', m).onclick = () => removeCharge(id)
  $('[data-save]', m).onclick = async () => {
    const f = Object.fromEntries($$('input[name]', m).map((i) => [i.name, i.value]))
    if (await attempt(() => api.updateCharge(id, f), 'Payment saved')) {
      closeModal()
      reload()
    }
  }
}

function removeCharge(id) {
  const c = S.data.charges.find((x) => x.id === id)
  if (!c) return
  return confirmBox({ title: 'Remove this payment?', text: `${c.name}, ${dayLabel(c.date)}: ${money(c.amount, c.currency)}. Use this when a payment did not really happen.`, ok: 'Remove', danger: true }).then(
    async (ok) => ok && (await attempt(() => api.deleteCharge(c.id), 'Payment removed')) && reload(),
  )
}

function addPayment(subId) {
  const subs = [...S.data.subs].sort((a, b) => a.name.localeCompare(b.name))
  if (!subs.length) return toast('Add a subscription first.', true)
  const first = subById(subId) ?? subs[0]
  const m = openModal(
    html`<header><h2>Add a payment</h2></header>
    <div class="body"><p class="muted" style="margin-top:0">For a charge outside the schedule: a one-off, a top-up, a charge from before you added the subscription.</p><div class="form">
      <label class="full">Subscription<select name="sub">${subs.map((s) => html`<option value="${s.id}" ${s.id === first.id ? raw('selected') : ''}>${s.name}</option>`)}</select></label>
      <label>Date<input type="date" name="date" value="${today()}" /></label>
      <label>Amount (<span id="payCur">${first.currency}</span>)<input type="number" step="0.01" min="0" name="amount" value="${first.price}" /></label>
      <label class="full">Note<input name="note" placeholder="optional" /></label>
    </div></div>
    <footer><span class="spacer"></span><button data-close>Cancel</button><button class="primary" data-save>Add</button></footer>`,
    { narrow: true },
  )
  $('select[name=sub]', m).onchange = (e) => {
    const s = subById(e.target.value)
    $('#payCur', m).textContent = s.currency
    $('input[name=amount]', m).value = s.price
  }
  $('[data-close]', m).onclick = closeModal
  $('[data-save]', m).onclick = async () => {
    const f = Object.fromEntries($$('[name]', m).map((i) => [i.name, i.value]))
    if (await attempt(() => api.addCharge(f.sub, f), 'Payment added')) {
      closeModal()
      reload()
    }
  }
}

// ---------- Settings ----------

function viewSettings(el) {
  const s = S.data.settings
  const r = S.data.rates
  const inUse = [...new Set(S.data.subs.map((x) => x.currency))].filter((c) => c !== s.mainCurrency)
  el.innerHTML = toString(html`
    <div class="page-head"><h1>Settings</h1></div>
    <div class="settings">
      <div class="card"><h2>Money</h2>
        <div class="field"><div>Main currency<span class="hint">Totals and charts are shown in it; other currencies are converted.</span></div>
          <select data-set="mainCurrency">${core.CURRENCIES.map((c) => html`<option ${c === s.mainCurrency ? raw('selected') : ''}>${c}</option>`)}</select></div>
        <div class="field"><div>Monthly budget<span class="hint">Optional. The Overview shows how much of it your subscriptions use.</span></div>
          <input type="number" min="0" step="1" data-set="budget" value="${s.budget ?? ''}" placeholder="none" /></div>
      </div>
      <div class="card"><h2>Reminders</h2>
        <div class="field"><div>Days before a payment<span class="hint">Monthly, weekly… subscriptions. Each subscription can have its own.</span></div>
          <input type="number" min="0" max="60" data-set="remindDays" value="${s.remindDays}" /></div>
        <div class="field"><div>Days before a yearly payment<span class="hint">Also for plans of 6 months or more: time to decide whether to keep it.</span></div>
          <input type="number" min="0" max="60" data-set="remindDaysLong" value="${s.remindDaysLong}" /></div>
        <div class="field"><div>Also on the day itself</div><input type="checkbox" data-set="remindOnDay" ${s.remindOnDay ? raw('checked') : ''} /></div>
        <div class="field"><div>Not before (hour)<span class="hint">No notifications earlier in the day; they wait until then.</span></div>
          <input type="number" min="0" max="23" data-set="quietBefore" value="${s.quietBefore}" /></div>
      </div>
      ${S.data.remote
        ? html`<div class="card"><h2>This phone</h2>
          <p class="muted" style="margin-top:0">You're using the app on the computer through Tailscale. Everything you change here is saved there, and the reminders come from the computer. Tip: your browser's menu › <b>Add to Home screen</b> makes it an app icon.</p>
          <div class="actions-row"><button data-action="csv">Payments as CSV</button><button class="danger" data-action="signout">Sign out this phone</button></div>
        </div>`
        : html`<div class="card" id="phoneCard"><h2>Phone access</h2><p class="muted">Checking Tailscale…</p></div>`}
      ${S.data.remote ? '' : html`<div class="card"><h2>App</h2>
        <div class="field"><div>Start with Windows<span class="hint">${S.data.packaged ? 'Starts hidden in the tray, so reminders keep coming.' : 'Only in the built app (npm run dist), not while developing.'}</span></div>
          <input type="checkbox" data-set="startWithWindows" ${s.startWithWindows ? raw('checked') : ''} ${S.data.packaged ? '' : raw('disabled')} /></div>
        <div class="field"><div>Your name<span class="hint">Optional: the assistant calls you by it. Stays on this computer.</span></div>
          <input data-set="ownerName" value="${s.ownerName ?? ''}" placeholder="—" style="width:160px" /></div>
        <div class="field"><div>Closing the window<span class="hint">keeps the app in the tray (bottom right). Right-click its icon › Quit to stop it.</span></div><span></span></div>
        <div class="field"><div>Version<span class="hint">${S.data.version}</span></div><span></span></div>
      </div>`}
      <div class="card" id="aiCard"><h2>Assistant</h2><p class="muted">Loading the models…</p></div>
      <div class="card"><h2>Exchange rates</h2>
        <div class="field"><div>${r ? html`Rates of <b>${dayLabel(r.date)}</b><span class="hint">${r.source}. Updated every 12 hours while the app runs.</span>` : html`No rates yet<span class="hint">They load from the European Central Bank as soon as the computer is online.</span>`}</div>
          <button data-action="rates">Refresh</button></div>
        ${inUse.length && r ? html`<div class="field"><div class="muted">${inUse.map((c) => `1 ${c} = ${money(convert(1, c, s.mainCurrency, r) ?? NaN, s.mainCurrency)}`).join(' · ')}</div><span></span></div>` : ''}
      </div>
      ${S.data.remote ? '' : html`<div class="card"><h2>Your data</h2>
        <p class="muted" style="margin-top:0">Everything stays on this computer, in one file. A copy is kept each day (the last 30) in its backups folder.</p>
        <div class="actions-row">
          <button data-action="folder">Open data folder</button>
          <button data-action="export">Export (JSON)</button>
          <button data-action="import">Import…</button>
          <button data-action="csv">Payments as CSV</button>
        </div>
      </div>`}
    </div>`)
  if (!S.data.remote) phoneCard()
  aiCard()
  $$('[data-set]', el).forEach((input) =>
    input.addEventListener('change', async () => {
      const k = input.dataset.set
      const v = input.type === 'checkbox' ? input.checked : input.value
      if (await attempt(() => api.saveSettings({ [k]: v }), 'Saved')) reload()
      else reload()
    }),
  )
}

/** Settings › Assistant: which model answers in the Assistant (Claude on the subscription, or a Venice model with the user's key). */
async function aiCard() {
  const card = $('#aiCard')
  let m
  try {
    m = await api.aiModels()
  } catch (err) {
    if (card) card.innerHTML = toString(html`<h2>Assistant</h2><p class="error-line">${err.message}</p>`)
    return
  }
  if (!card?.isConnected) return
  const price = (v) => (v.price ? ` · $${v.price.input} / $${v.price.output} per M tokens` : '')
  const onVenice = !m.claude.some((c) => c.id === m.current)
  const known = onVenice ? m.venice.find((v) => v.id === m.current) : null
  card.innerHTML = toString(html`<h2>Assistant</h2>
    <div class="field"><div>Model<span class="hint">Claude models run on your Claude subscription (no extra cost). Venice.ai models are paid per use from your Venice account${S.data.remote ? '' : ', with your API key below'}. The choice applies to the next reply, in every chat.</span></div><span></span></div>
    <select id="aiModel" style="width:100%;margin:2px 0 8px">
      <optgroup label="Claude · your subscription">${m.claude.map((c) => html`<option value="${c.id}" ${c.id === m.current ? raw('selected') : ''}>${c.name}${c.id === 'claude-sonnet-5-6' ? ' (default)' : ''}</option>`)}</optgroup>
      <optgroup label="Venice.ai · paid per use">${m.venice.map((v) => html`<option value="${v.id}" ${v.id === m.current ? raw('selected') : ''}>${v.name}${v.vision ? ' · sees pictures' : ''}${price(v)}</option>`)}
        ${onVenice && !known ? html`<option value="${m.current}" selected>${m.current}</option>` : ''}</optgroup>
    </select>
    ${m.error ? html`<p class="error-line" style="margin:0 0 6px">Venice's model list didn't load (${m.error}). Claude models still work.</p>` : ''}
    ${onVenice && !m.keySet ? html`<p class="error-line" style="margin:0 0 6px">This model needs your Venice API key${S.data.remote ? ' (add it in the app on the computer)' : ' (below)'}.</p>` : ''}
    ${S.data.remote
      ? ''
      : html`<div class="field"><div>Venice API key<span class="hint">${m.keySet ? 'Saved on this computer. It never leaves it except to Venice, and the phone never sees it.' : 'From venice.ai › Settings › API. Kept on this computer only.'}</span></div>
          <div class="pair" style="max-width:320px"><input type="password" id="veniceKey" placeholder="${m.keySet ? '•••••••• (saved)' : 'Paste the key'}" autocomplete="off" /><button id="veniceKeySave">${m.keySet ? 'Replace' : 'Save'}</button>${m.keySet ? html`<button class="ghost" id="veniceKeyClear">Remove</button>` : ''}</div></div>`}`)
  $('#aiModel', card).addEventListener('change', async (e) => {
    const id = e.target.value
    const v = m.venice.find((x) => x.id === id)
    if (await attempt(() => api.saveSettings({ aiModel: id === 'claude-sonnet-5-6' ? '' : id }), `The assistant now uses ${v?.name ?? m.claude.find((c) => c.id === id)?.name ?? id}`)) reload()
  })
  $('#veniceKeySave', card)?.addEventListener('click', async () => {
    if (await attempt(() => api.setVeniceKey($('#veniceKey', card).value), 'Venice API key saved')) aiCard()
  })
  $('#veniceKeyClear', card)?.addEventListener('click', async () => {
    if (await attempt(() => api.setVeniceKey(''), 'Venice API key removed')) aiCard()
  })
}

/** Settings › Phone access (on the computer): Tailscale, the phone password, the signed-in devices. */
async function phoneCard() {
  const card = $('#phoneCard')
  let st
  try {
    st = await api.remoteStatus()
  } catch (err) {
    if (card) card.innerHTML = toString(html`<h2>Phone access</h2><p class="error-line">${err.message}</p>`)
    return
  }
  if (!card?.isConnected) return
  const ts = st.tailscale
  const step = (done, text) => html`<li class="${done ? 'done' : ''}"><span class="tick">${done ? '✓' : ''}</span><div>${text}</div></li>`
  const ago = (t) => (t ? dayLabel(todayStr(new Date(t * 1000))) : '—')
  card.innerHTML = toString(html`<h2>Phone access <span class="spacer"></span><button class="ghost small" data-phone="refresh">Check again</button></h2>
    <p class="muted" style="margin-top:0">Open the app on your phone through Tailscale (only your own devices can reach it). It's the same app, with the same data.</p>
    <ol class="steps">
      ${step(ts.installed && ts.running, ts.installed ? (ts.running ? html`Tailscale runs on this computer as <b>${ts.name}</b>` : html`Tailscale is installed but not connected (${ts.state ?? 'stopped'}): open it and sign in.`) : html`Install Tailscale on this computer (tailscale.com/download) and sign in.`)}
      ${step(st.passwordSet, html`<div>A phone password ${st.passwordSet ? '(set; you can change it)' : '(asked once on each phone)'}</div>
        <div class="pair" style="margin-top:6px;max-width:360px"><input type="password" id="phonePw" placeholder="${st.passwordSet ? 'New password' : 'At least 6 characters'}" autocomplete="new-password" /><button data-phone="password">${st.passwordSet ? 'Change' : 'Set'}</button></div>`)}
      ${step(ts.served && st.listening, ts.served
        ? html`Passed on to the phone at <b class="mono">${ts.address}</b> <button class="ghost small" data-phone="copy" data-address="${ts.address}">Copy</button>`
        : html`<div>Pass the app on to the tailnet (port 10000, this computer only listens to itself)</div><button style="margin-top:6px" data-phone="serve" ${ts.running ? '' : raw('disabled')}>Turn on</button>`)}
      ${step(st.devices.length > 0, html`On the phone: install Tailscale with the same account, open ${ts.address ? html`<b class="mono">${ts.address}</b>` : 'the address above'}, sign in with the password, then browser menu › <b>Add to Home screen</b>.`)}
      ${step(st.autostart, html`<div>${st.autostart ? 'Starts when the computer starts, before you sign in to Windows' : 'Optional: start when the computer starts, before you sign in to Windows'}</div>
        <div class="muted" style="font-size:12.5px">Without this, the phone reaches the app only once you have signed in. With it, a copy without a window runs from boot (the phone and the assistant work), and the app takes over from it when you sign in. Reminders wait for the app. Windows asks for permission to add the start-up task.</div>
        <button style="margin-top:6px" data-phone="autostart" data-on="${st.autostart ? '' : '1'}" ${st.canAutostart && (st.autostart || st.passwordSet) ? '' : raw('disabled')}>${st.autostart ? 'Turn off' : 'Turn on'}</button>${st.canAutostart ? '' : html` <span class="muted">only in the built app</span>`}`)}
    </ol>
    ${!st.listening ? html`<p class="error-line">The app's phone server isn't running (port ${st.port} taken?). Restart the app.</p>` : ''}
    ${st.devices.length
      ? html`<h2 style="margin-top:14px">Signed-in devices</h2>
        ${st.devices.map((d) => html`<div class="field"><div>${d.device}<span class="hint">Signed in ${ago(d.at)} · last seen ${ago(d.seen)}</span></div><button class="small" data-phone="forget" data-id="${d.id}">Sign out</button></div>`)}`
      : ''}`)
  $$('[data-phone]', card).forEach((b) =>
    b.addEventListener('click', async () => {
      const what = b.dataset.phone
      if (what === 'refresh') return phoneCard()
      if (what === 'copy') return navigator.clipboard.writeText(b.dataset.address).then(() => toast('Address copied'))
      if (what === 'password') {
        const pw = $('#phonePw', card).value
        if (await attempt(() => api.setPhonePassword(pw), 'Phone password saved')) phoneCard()
        return
      }
      if (what === 'forget') {
        if (await attempt(() => api.forgetDevice(b.dataset.id), 'Signed out: it needs the password again')) phoneCard()
        return
      }
      if (what === 'autostart') {
        b.disabled = true
        b.textContent = 'Waiting for Windows…'
        if (await attempt(() => api.setAutostart(!!b.dataset.on))) toast(b.dataset.on ? 'Turned on: it starts with the computer from now on' : 'Turned off')
        return phoneCard()
      }
      if (what === 'serve') {
        b.disabled = true
        b.textContent = 'Turning on…'
        const r = await attempt(() => api.tailscaleServe())
        if (r && !r.ok) {
          if (r.link) api.openUrl(r.link)
          toast(r.link ? 'Tailscale needs HTTPS turned on for your tailnet: allow it on the page that opened, then press Turn on again.' : `Tailscale said: ${r.said || 'it did not work'}`, true)
        }
        phoneCard()
      }
    }),
  )
}

// ---------- the subscription form ----------

function openForm(sub = null) {
  const t = today()
  const isNew = !sub
  const v = sub ?? { name: '', price: '', currency: main(), every: 1, unit: 'month', anchor: '', since: '', trial: false, category: '', payment: '', remindDays: null, url: '', notes: '', color: null }
  const cats = [...new Set([...CATEGORIES, ...S.data.subs.map((s) => s.category)])]
  const cards = [...new Set(S.data.subs.map((s) => s.payment).filter(Boolean))]
  const st = sub ? stateOf(sub, t) : 'active'
  const paidCount = sub ? S.data.charges.filter((c) => c.subId === sub.id).length : 0
  const m = openModal(html`
    <header><span id="formAvatar">${avatar(v)}</span><h2>${isNew ? 'Add a subscription' : v.name}</h2>${sub ? badge(sub) : ''}</header>
    <div class="body">
      <form class="form" id="subForm" autocomplete="off">
        <label class="full">Name<input name="name" list="presets" value="${v.name}" placeholder="Netflix, Spotify, Claude…" required /></label>
        <label>Price<div class="pair"><input name="price" type="number" step="0.01" min="0" value="${v.price}" placeholder="0.00" /><select name="currency">${[...new Set([v.currency, ...core.CURRENCIES])].map((c) => html`<option ${c === v.currency ? raw('selected') : ''}>${c}</option>`)}</select></div></label>
        <label>Charges every<div class="pair"><input class="every" name="every" type="number" min="1" max="120" step="1" value="${v.every}" /><select name="unit" style="flex:1;width:auto">${Object.entries(core.UNITS).map(([k, u]) => html`<option value="${k}" ${k === v.unit ? raw('selected') : ''}>${v.every === 1 ? u.one : u.many}</option>`)}</select></div></label>
        <label>Next payment<input name="anchor" type="date" value="${isNew ? v.anchor : (nextCharge(v, t) ?? v.anchor)}" /></label>
        <label><span>Paying since <span class="faint">(optional: earlier payments go into Payments)</span></span><input name="since" type="date" value="${v.since}" /></label>
        <label class="inline full"><input type="checkbox" name="trial" ${v.trial && (isNew || t < v.since) ? raw('checked') : ''} /> It's a free trial for now: the first payment is the next payment date</label>
        <label>Category<input name="category" list="cats" value="${v.category}" placeholder="Streaming, AI, Gaming…" /></label>
        <label>Paid with<input name="payment" list="cards" value="${v.payment}" placeholder="e.g. Visa …1234, PayPal" /></label>
        <label><span>Remind me <span class="faint">(days before; empty = the default)</span></span><input name="remindDays" type="number" min="0" max="60" value="${v.remindDays ?? ''}" placeholder="default" /></label>
        <label>Colour<div class="swatches">${COLORS.map((c) => html`<button type="button" data-color="${c}" class="${v.color === c ? 'on' : ''}" style="background:${raw(c)}" aria-label="Colour ${c}"></button>`)}</div></label>
        <label class="full"><span>Manage / cancel page <span class="faint">(optional link)</span></span><div class="pair"><input name="url" value="${v.url}" placeholder="https://…" />${v.url ? html`<button type="button" data-open-url>Open</button>` : ''}</div></label>
        <label class="full">Notes<textarea name="notes" placeholder="Plan, shared with someone, why you keep it…">${v.notes}</textarea></label>
        <div class="preview" id="preview"></div>
        ${sub?.priceHistory?.length ? html`<div class="hist full" style="grid-column:1/-1">Price before: ${sub.priceHistory.map((p) => `${money(p.price, p.currency)} (until ${dayLabel(p.until)})`).join(', ')}</div>` : ''}
        <div class="error-line full hidden" id="formErr" style="grid-column:1/-1"></div>
      </form>
      <datalist id="presets">${PRESETS.map(([n]) => html`<option value="${n}"></option>`)}</datalist>
      <datalist id="cats">${cats.map((c) => html`<option value="${c}"></option>`)}</datalist>
      <datalist id="cards">${cards.map((c) => html`<option value="${c}"></option>`)}</datalist>
    </div>
    <footer>
      ${sub
        ? html`<button class="danger" data-act="delete">Delete</button>
          ${st === 'paused' ? html`<button data-act="resume">Resume</button>` : st === 'ended' || st === 'ending' ? html`<button data-act="reactivate">Subscribe again</button>` : html`<button data-act="pause">Pause</button><button data-act="cancel">Cancelled it…</button>`}
          <button data-act="payment">Add a payment</button>`
        : ''}
      <span class="spacer"></span>
      <button data-close>${isNew ? 'Cancel' : 'Close'}</button>
      <button class="primary" data-save>${isNew ? 'Add' : 'Save'}</button>
    </footer>`)

  const form = $('#subForm', m)
  const F = (n) => form.elements.namedItem(n) // not form.name: that is the form's own name
  let color = v.color
  const read = () => {
    const f = Object.fromEntries(new FormData(form).entries())
    return { ...f, trial: F('trial').checked, color, id: sub?.id }
  }
  const preview = () => {
    const f = read()
    const every = Math.trunc(Number(f.every)) || 1
    const opts = $$('option', F('unit'))
    opts.forEach((o) => (o.textContent = every === 1 ? core.UNITS[o.value].one : core.UNITS[o.value].many))
    const price = Number(f.price)
    if (!f.anchor || !Number.isFinite(price) || f.price === '') {
      $('#preview', m).innerHTML = 'Fill in the price and the next payment date to see the schedule.'
      return
    }
    const s = { ...f, price, every, since: f.trial ? f.anchor : f.since || f.anchor, status: sub?.status ?? 'active', until: sub?.until ?? null }
    const pm = perMonth(s)
    const pmMain = convert(pm, f.currency, main(), S.data.rates)
    const nexts = upcomingBetween({ ...s, status: 'active' }, t, addMonths(t, 60)).slice(0, 3)
    const past = isNew ? core.chargesBetween(s, s.since, t) : []
    $('#preview', m).innerHTML = toString(html`
      <div><b>${money(pm, f.currency)}</b> a month · <b>${money(pm * 12, f.currency)}</b> a year${f.currency !== main() && pmMain !== null ? ` (≈ ${m$(pmMain)} a month)` : ''} · ${cycleLabel(s)}</div>
      <div>Next payments: ${nexts.length ? nexts.map((d) => dayLabel(d)).join(', ') : 'none'}</div>
      ${past.length ? html`<div>${plural(past.length, 'earlier payment')} (${money(past.length * price, f.currency)}) since ${dayLabel(s.since)} will be added to Payments.</div>` : ''}`)
  }
  const paintAvatar = () => ($('#formAvatar', m).innerHTML = toString(avatar({ name: F('name').value || '?', color })))
  form.addEventListener('input', paintAvatar)
  form.addEventListener('input', preview)
  form.addEventListener('change', preview)
  F('name').addEventListener('change', () => {
    const p = PRESETS.find(([n]) => n.toLowerCase() === F('name').value.trim().toLowerCase())
    if (p && !F('category').value) F('category').value = p[1]
  })
  $$('[data-color]', m).forEach((b) =>
    b.addEventListener('click', () => {
      color = b.dataset.color
      $$('[data-color]', m).forEach((x) => x.classList.toggle('on', x === b))
      paintAvatar()
    }),
  )
  $('[data-open-url]', m)?.addEventListener('click', () => api.openUrl(F('url').value))
  preview()

  const fail = (msg) => {
    const e = $('#formErr', m)
    e.textContent = msg
    e.classList.remove('hidden')
  }
  const save = async () => {
    try {
      const f = read()
      if (f.trial) f.since = f.anchor
      if (!isNew && !f.since) f.since = sub.since
      await api.saveSub(f)
      closeModal()
      toast(isNew ? `${f.name} added` : 'Saved')
      reload()
      return true
    } catch (err) {
      fail(err.message)
      return false
    }
  }
  $('[data-save]', m).onclick = save
  form.addEventListener('submit', (e) => (e.preventDefault(), save()))
  $('[data-close]', m).onclick = closeModal

  $$('[data-act]', m).forEach((b) =>
    b.addEventListener('click', async () => {
      const act = b.dataset.act
      if (act === 'payment') return addPayment(sub.id)
      if (act === 'delete') {
        const r = await confirmBox({
          title: `Delete ${sub.name}?`,
          text: 'It disappears from the list, the totals and the reminders. If you only stopped paying, "Cancelled it…" keeps its history in the totals instead.',
          ok: 'Delete',
          no: 'Back',
          danger: true,
          extra: paidCount ? `<label class="muted" style="display:flex;gap:8px;align-items:center;margin-top:10px"><input type="checkbox" name="removePayments" /> Also remove its ${paidCount} logged payment${paidCount === 1 ? '' : 's'}</label>` : '',
        })
        if (!r) return openForm(sub) // back to the form
        if (await attempt(() => api.deleteSub(sub.id, { keepCharges: !r.removePayments }), `${sub.name} deleted`)) reload()
        return
      }
      if (act === 'cancel') {
        const end = nextCharge(sub, addDays(t, 1)) ?? t
        const r = await confirmBox({
          title: `Cancelled ${sub.name}`,
          text: 'Until which day can you still use it? There is no payment on or after that day (usually it is the next renewal date).',
          ok: 'Mark as cancelled',
          no: 'Back',
          extra: `<input type="date" name="until" value="${esc(end)}" style="margin-top:8px" />`,
        })
        if (!r) return openForm(sub)
        if (await attempt(() => api.setStatus(sub.id, 'cancel', r.until), `${sub.name} marked as cancelled`)) reload()
        return
      }
      const done = { pause: 'Paused: no payments or reminders until you resume it', resume: 'Resumed', reactivate: 'Active again' }[act]
      if (await attempt(() => api.setStatus(sub.id, act), done)) (closeModal(), reload())
    }),
  )
}

// ---------- wiring ----------

document.addEventListener('click', (e) => {
  const more = e.target.closest('#navMore')
  if (more) {
    const open = $('#morePanel').classList.toggle('hidden') === false
    more.setAttribute('aria-expanded', String(open))
    return
  }
  if (!e.target.closest('#morePanel')) $('#morePanel').classList.add('hidden')
  const navBtn = e.target.closest('#nav button[data-view], #morePanel button[data-view]')
  if (navBtn) {
    S.view = navBtn.dataset.view
    remember('view', S.view)
    $('#main').scrollTop = 0
    return render()
  }
  const go = e.target.closest('[data-goto]')
  if (go) {
    e.preventDefault()
    S.view = go.dataset.goto
    remember('view', S.view)
    return render()
  }
  if (e.target.closest('#modal')) return
  const subEl = e.target.closest('[data-sub]')
  if (subEl) return openForm(subById(subEl.dataset.sub))
  const f = e.target.closest('[data-filter]')
  if (f) return (S.filter = f.dataset.filter), render()
  const ct = e.target.closest('[data-ct]')
  if (ct) return (S.chartTable = ct.dataset.ct), remember('chartTable', S.chartTable), render()
  const cal = e.target.closest('[data-cal]')
  if (cal) {
    const step = Number(cal.dataset.cal)
    S.calMonth = step === 0 ? null : addMonths(S.calMonth ?? monthStart(today()), step)
    return render()
  }
  const dc = e.target.closest('[data-del-charge]')
  if (dc) return removeCharge(dc.dataset.delCharge)
  // The Edit button, or (on the phone, where the buttons are hidden) the whole row.
  const ec = e.target.closest('[data-edit-charge]')
  if (ec) return editCharge(ec.dataset.editCharge)
  const a = e.target.closest('[data-action]')
  if (!a) return
  const act = a.dataset.action
  if (act === 'add') return openForm()
  if (act === 'add-payment') return addPayment(S.paySub)
  if (act === 'csv') return attempt(async () => (await api.exportCsv()) && toast('Payments exported'))
  if (act === 'export') return attempt(async () => (await api.exportJson()) && toast('Exported'))
  if (act === 'import') return attempt(async () => (await api.importJson()) && (toast('Imported'), reload()))
  if (act === 'folder') return api.openDataFolder()
  if (act === 'signout') return confirmBox({ title: 'Sign out this phone?', text: 'It will need the phone password again.', ok: 'Sign out', danger: true }).then((ok) => ok && api.signOut())
  if (act === 'rates') return attempt(() => api.refreshRates(), 'Exchange rates updated').then(reload)
})

api.on('data:changed', reload)
api.on('chat:event', onChatEvent)
const purchasesContext = { S, api, reload, render, toast, attempt, confirmBox, openModal, closeModal, dayLabel, monthName, compact }
const remindersContext = { S, api, reload, toast, attempt, confirmBox, openModal, closeModal }
const spendingContext = {
  S,
  render,
  dayLabel,
  monthName,
  compact,
  openSub: (id) => subById(id) && openForm(subById(id)),
  openPurchase: (id) => openPurchaseForm(S.data.purchases.find((x) => x.id === id), purchasesContext),
}
const chatContext = { api, reload, toast, confirmBox, openModal, closeModal, isPhone: () => matchMedia('(max-width: 760px), (pointer: coarse)').matches }
api.on('ui:add', () => openForm())
api.on('ui:go', (page) => {
  S.view = page
  remember('view', page)
  render()
})
api.on('open:sub', async (id) => {
  await reload()
  const sub = subById(id)
  if (sub) openForm(sub)
})
// The day changes while the window stays open: redraw so "today" moves along.
let shownDay = today()
setInterval(() => {
  if (today() !== shownDay) {
    shownDay = today()
    reload()
  }
}, 60000)

// Test hooks (the screenshot switch in main.mjs uses them).
window.__go = (view) => ((S.view = view), render())
window.__open = (name) => openForm(S.data.subs.find((s) => s.name === name))
window.__add = () => openForm()

if (isWeb) document.body.classList.add('web')
await ready()
reload()
