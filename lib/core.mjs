// The app's arithmetic, shared by the main process and the window (no Node or Electron imports here).
// Days are local calendar days written 'YYYY-MM-DD', so they compare as plain strings.
//
// A subscription's schedule: `anchor` is one charge date (the next charge, as entered), and charges repeat every `every` `unit`s
// from it, forwards and backwards. `since` is the first charge that really happened (or will: a free trial ends there), `until`
// is the day access ends after cancelling (no charge on or after it). Paused subscriptions charge nothing.

export const LOCALE = 'en-GB'

export const UNITS = {
  day: { one: 'day', many: 'days', days: 1 },
  week: { one: 'week', many: 'weeks', days: 7 },
  month: { one: 'month', many: 'months', days: 30.436875 },
  year: { one: 'year', many: 'years', days: 365.2425 },
}

// ---------- days ----------

const pad = (n) => String(n).padStart(2, '0')
export const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`
const parts = (s) => s.split('-').map(Number)
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate()

export function todayStr(now = new Date()) {
  return ymd(now.getFullYear(), now.getMonth() + 1, now.getDate())
}

export function isDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = parts(s)
  return m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m)
}

export function addDays(s, n) {
  const [y, m, d] = parts(s)
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

/** Whole months later (or earlier); the 31st becomes the last day of a shorter month. */
export function addMonths(s, n) {
  const [y, m, d] = parts(s)
  const i = y * 12 + (m - 1) + n
  const ny = Math.floor(i / 12)
  const nm = i - ny * 12 + 1
  return ymd(ny, nm, Math.min(d, daysIn(ny, nm)))
}

export function daysBetween(a, b) {
  const [y1, m1, d1] = parts(a)
  const [y2, m2, d2] = parts(b)
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000)
}

export const monthKey = (s) => s.slice(0, 7)
export const monthStart = (s) => `${s.slice(0, 7)}-01`
export const monthEnd = (s) => addDays(addMonths(monthStart(s), 1), -1)

// ---------- schedule ----------

function shift(anchor, unit, n) {
  if (unit === 'day') return addDays(anchor, n)
  if (unit === 'week') return addDays(anchor, 7 * n)
  if (unit === 'year') return addMonths(anchor, 12 * n)
  return addMonths(anchor, n)
}

/** The k-th charge of the schedule (k = 0 is the anchor; negative k are earlier charges). */
export const occurrence = (sub, k) => shift(sub.anchor, sub.unit, k * sub.every)

/** Index of the first charge of the schedule on or after `day` (ignoring since/until). */
function firstIndexFrom(sub, day) {
  let k = Math.floor(daysBetween(sub.anchor, day) / (UNITS[sub.unit].days * sub.every)) - 2
  while (occurrence(sub, k) < day) k++
  while (occurrence(sub, k - 1) >= day) k--
  return k
}

/** Charge days in [from, to], honouring since and until (not paused: callers decide that). */
export function chargesBetween(sub, from, to) {
  const lo = sub.since && sub.since > from ? sub.since : from
  if (lo > to) return []
  const out = []
  for (let k = firstIndexFrom(sub, lo); out.length < 10000; k++) {
    const d = occurrence(sub, k)
    if (d > to || (sub.until && d >= sub.until)) break
    out.push(d)
  }
  return out
}

/** Charges still to come in [from, to]: none while paused. */
export const upcomingBetween = (sub, from, to) => (sub.status === 'paused' || (sub.status === 'cancelled' && !sub.until) ? [] : chargesBetween(sub, from, to))

/** The next charge on or after `today`, or null (paused, or cancelled with nothing left). */
export function nextCharge(sub, today) {
  if (sub.status === 'paused' || (sub.status === 'cancelled' && !sub.until)) return null
  const from = sub.since && sub.since > today ? sub.since : today
  const d = occurrence(sub, firstIndexFrom(sub, from))
  return sub.until && d >= sub.until ? null : d
}

/** 'active' | 'trial' | 'paused' | 'ending' (cancelled, access until a later day) | 'ended'. */
export function stateOf(sub, today) {
  if (sub.status === 'paused') return 'paused'
  if ((sub.until && sub.until <= today) || (sub.status === 'cancelled' && !sub.until)) return 'ended'
  if (sub.status === 'cancelled' || sub.until) return 'ending'
  if (sub.trial && sub.since && today < sub.since) return 'trial'
  return 'active'
}

/** Still charging: counted in the monthly and yearly totals. */
export const isCounted = (sub, today) => nextCharge(sub, today) !== null

/** The price spread over one month (a yearly €120 is €10 a month). */
export function perMonth(sub) {
  const months = { day: 1 / 30.436875, week: 7 / 30.436875, month: 1, year: 12 }[sub.unit] * sub.every
  return sub.price / months
}

export function cycleLabel(sub) {
  const u = UNITS[sub.unit]
  if (sub.every === 1) return { day: 'daily', week: 'weekly', month: 'monthly', year: 'yearly' }[sub.unit]
  return `every ${sub.every} ${u.many}`
}

export function cycleShort(sub) {
  const u = UNITS[sub.unit]
  return sub.every === 1 ? `/ ${u.one}` : `/ ${sub.every} ${u.many}`
}

// ---------- money ----------

/** Converts with ECB rates ({ base, rates }); null when a rate is missing. */
export function convert(amount, from, to, rates) {
  if (from === to) return amount
  const r = rates?.rates
  if (!r) return null
  const rf = from === rates.base ? 1 : r[from]
  const rt = to === rates.base ? 1 : r[to]
  if (!rf || !rt) return null
  return (amount / rf) * rt
}

/** A logged charge in the main currency: what was stored when it was logged (or set by hand), else converted now. */
export function chargeInMain(c, main, rates) {
  if (c.mainCurrency === main && typeof c.main === 'number') return c.main
  return convert(c.amount, c.currency, main, rates)
}

const formatters = new Map()
export function money(amount, currency, { whole = false } = {}) {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return '—'
  const key = `${currency}|${whole}`
  if (!formatters.has(key)) {
    try {
      formatters.set(key, new Intl.NumberFormat(LOCALE, { style: 'currency', currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 }))
    } catch {
      formatters.set(key, { format: (n) => `${n.toFixed(whole ? 0 : 2)} ${currency}` })
    }
  }
  return formatters.get(key).format(amount)
}

// Avatar colours (decoration only: they never carry meaning in a chart).
export const AVATAR_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263']

export const CURRENCIES = ['EUR', 'USD', 'GBP', 'BRL', 'CHF', 'JPY', 'CAD', 'AUD', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'TRY', 'CNY', 'HKD', 'SGD', 'KRW', 'INR', 'MXN', 'NZD', 'ZAR', 'ILS', 'ISK', 'PHP', 'THB', 'IDR', 'MYR']

// ---------- reminders ----------

/** How many days before a charge the reminder comes. Yearly (and 6+ month) plans get the longer lead. */
export function leadDays(sub, settings) {
  if (Number.isInteger(sub.remindDays)) return sub.remindDays
  const long = sub.unit === 'year' || (sub.unit === 'month' && sub.every >= 6)
  return long ? (settings.remindDaysLong ?? 7) : (settings.remindDays ?? 3)
}

export const whenLabel = (days) => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : days < 0 ? `${-days} days ago` : `in ${days} days`)

/**
 * The reminders due now that were not sent yet. Each charge gets at most two: one when it comes within the lead time, one on the
 * day itself. `notified` holds the keys already sent. Nothing before the quiet hour ends.
 */
export function dueReminders({ subs, settings, notified }, now = new Date()) {
  if (now.getHours() < (settings.quietBefore ?? 8)) return []
  const today = todayStr(now)
  const out = []
  for (const sub of subs) {
    const next = nextCharge(sub, today)
    if (!next) continue
    const days = daysBetween(today, next)
    const lead = leadDays(sub, settings)
    let key = null
    if (days === 0) key = settings.remindOnDay === false ? null : `${sub.id}|${next}|day`
    else if (days <= lead) key = `${sub.id}|${next}|lead`
    if (key && !notified?.[key]) out.push({ key, sub, date: next, days, trial: stateOf(sub, today) === 'trial' })
  }
  return out.sort((a, b) => a.days - b.days)
}

// ---------- reminders (local date and time 'YYYY-MM-DDTHH:MM') ----------

export const REPEATS = { none: 'once', day: 'every day', week: 'every week', month: 'every month', year: 'every year' }

export function nowLocal(now = new Date()) {
  return `${todayStr(now)}T${pad(now.getHours())}:${pad(now.getMinutes())}`
}

export function isDateTime(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) && isDay(s.slice(0, 10)) && Number(s.slice(11, 13)) < 24 && Number(s.slice(14, 16)) < 60
}

/** Accepts 'YYYY-MM-DDTHH:MM', 'YYYY-MM-DD HH:MM' or a bare date (09:00). Returns the canonical form or null. */
export function toDateTime(s) {
  const t = String(s ?? '').trim().replace(' ', 'T')
  if (isDay(t)) return `${t}T09:00`
  const m = t.match(/^(\d{4}-\d{2}-\d{2})T(\d{1,2}):(\d{2})/)
  if (!m) return null
  const out = `${m[1]}T${pad(Number(m[2]))}:${m[3]}`
  return isDateTime(out) ? out : null
}

export const dateTimeToDate = (s) => new Date(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)), Number(s.slice(11, 13)), Number(s.slice(14, 16)))

export function addMinutes(s, n) {
  return nowLocal(new Date(dateTimeToDate(s).getTime() + n * 60000))
}

/** The next time a repeating reminder is due after `after` (its time of day kept; months clamp like payments do). */
export function nextRepeat(due, repeat, after) {
  if (!repeat || repeat === 'none') return null
  const time = due.slice(10)
  let d = due.slice(0, 10)
  for (let i = 0; i < 5000; i++) {
    d = repeat === 'day' ? addDays(d, 1) : repeat === 'week' ? addDays(d, 7) : repeat === 'year' ? addMonths(d, 12) : addMonths(d, 1)
    if (`${d}${time}` > after) return `${d}${time}`
  }
  return null
}

/** Due now (and not snoozed): it should be nagging. */
export const isActiveReminder = (r, now) => !r.done && r.due <= now && (!r.snoozedUntil || r.snoozedUntil <= now)
