// The app's data: one JSON file (data.json) in the data folder, written whole and atomically (temp file, then rename), with a
// copy kept in backups/ once a day (the last 30). Every change goes through here, in the main process.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { addMinutes, nextRepeat, nowLocal, REPEATS, toDateTime, addDays, AVATAR_COLORS, chargesBetween, convert, CURRENCIES, isDay, nextCharge, todayStr, UNITS } from './core.mjs'

export const DEFAULT_SETTINGS = {
  mainCurrency: 'EUR',
  remindDays: 3, // monthly, weekly… plans
  remindDaysLong: 7, // yearly plans (and every 6+ months)
  remindOnDay: true,
  quietBefore: 8, // no notification before this hour
  budget: null, // per month, in the main currency
  startWithWindows: true,
  trayHintShown: false,
  ownerName: '', // how the assistant calls the user (optional)
  aiModel: '', // the assistant's model: '' = the default Claude model (lib/claude.mjs), a claude-… id, or a Venice model id
}

// remote: the phone password (scrypt) and the signed-in phones (see remote.mjs). Never exported.
// purchases: one-off purchases (not subscriptions), shown in the Purchases tab.
// reminders: things to do at a time; heavy ones nag every few minutes until marked done (main.mjs).
const empty = () => ({ version: 1, subs: [], charges: [], purchases: [], reminders: [], settings: { ...DEFAULT_SETTINGS }, rates: null, notified: {}, remote: { password: null, sessions: [] }, secrets: {} })
// secrets: keys for other services (the Venice API key). Never sent to the page, never exported.

export function createStore(dir) {
  mkdirSync(join(dir, 'backups'), { recursive: true })
  const file = join(dir, 'data.json')
  let data = load()

  function load() {
    if (!existsSync(file)) return empty()
    try {
      const d = JSON.parse(readFileSync(file, 'utf8'))
      return { ...empty(), ...d, settings: { ...DEFAULT_SETTINGS, ...d.settings } }
    } catch (err) {
      // A broken file is kept aside rather than overwritten, and the app starts from the newest backup.
      const aside = `${file}.broken-${Date.now()}`
      renameSync(file, aside)
      const latest = backups().at(-1)
      if (latest) return { ...empty(), ...JSON.parse(readFileSync(join(dir, 'backups', latest), 'utf8')) }
      return empty()
    }
  }

  function backups() {
    return readdirSync(join(dir, 'backups')).filter((f) => /^data-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
  }

  function save() {
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2))
    renameSync(tmp, file)
    const today = `data-${todayStr()}.json`
    if (!existsSync(join(dir, 'backups', today))) {
      copyFileSync(file, join(dir, 'backups', today))
      for (const old of backups().slice(0, -30)) rmSync(join(dir, 'backups', old), { force: true })
    }
  }

  // ---------- charges ----------

  function makeCharge(sub, date, extra = {}) {
    const main = data.settings.mainCurrency
    const inMain = convert(sub.price, sub.currency, main, data.rates)
    return { id: randomUUID(), subId: sub.id, name: sub.name, date, amount: sub.price, currency: sub.currency, main: inMain, mainCurrency: main, auto: true, ...extra }
  }

  /** Logs every charge that came due since the app last looked (also while it was closed). Returns how many were added. */
  function catchUp(today = todayStr()) {
    let added = 0
    for (const sub of data.subs) {
      const from = addDays(sub.loggedThrough ?? addDays(today, -1), 1)
      if (sub.status !== 'paused' && from <= today) {
        for (const d of chargesBetween(sub, from, today)) {
          data.charges.push(makeCharge(sub, d))
          added++
        }
      }
      sub.loggedThrough = today
    }
    if (added) sortCharges()
    return added
  }

  const sortCharges = () => data.charges.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))

  // ---------- subscriptions ----------

  function clean(input, old) {
    const name = String(input.name ?? '').trim()
    if (!name) throw new Error('The subscription needs a name.')
    const price = Math.round(Number(input.price) * 100) / 100
    if (!Number.isFinite(price) || price < 0) throw new Error('The price must be a number (0 or more).')
    const currency = String(input.currency ?? '').toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Pick a currency.')
    const unit = String(input.unit)
    if (!UNITS[unit]) throw new Error('Pick how often it charges.')
    const every = Math.trunc(Number(input.every))
    if (!(every >= 1 && every <= 120)) throw new Error('"Every" must be a whole number from 1 to 120.')
    if (!isDay(input.anchor)) throw new Error('Enter the next charge date.')
    const since = input.since ? String(input.since) : input.anchor
    if (!isDay(since)) throw new Error('"Paying since" is not a valid date.')
    const remind = input.remindDays === '' || input.remindDays === null || input.remindDays === undefined ? null : Math.trunc(Number(input.remindDays))
    if (remind !== null && !(remind >= 0 && remind <= 60)) throw new Error('Reminder days must be from 0 to 60 (or empty for the default).')
    const url = String(input.url ?? '').trim()
    if (url && !/^https?:\/\//i.test(url)) throw new Error('The link must start with http:// or https://')
    return {
      ...(old ?? {}),
      name,
      price,
      currency,
      unit,
      every,
      anchor: input.anchor,
      since,
      trial: !!input.trial,
      category: String(input.category ?? '').trim() || 'Other',
      payment: String(input.payment ?? '').trim(),
      remindDays: remind,
      url,
      notes: String(input.notes ?? '').trim(),
      color: /^#[0-9a-f]{6}$/i.test(input.color) ? input.color : (old?.color ?? null),
    }
  }

  /** `backfill: false`: for a new subscription, don't log its past payments (they come from a statement instead, see setPayments). */
  function saveSub(input, { backfill = true } = {}) {
    const today = todayStr()
    const old = input.id ? data.subs.find((s) => s.id === input.id) : null
    if (input.id && !old) throw new Error('That subscription no longer exists.')
    const sub = clean(input, old)
    if (!old) {
      sub.id = randomUUID()
      sub.status = 'active'
      sub.created = today
      sub.priceHistory = []
      if (!sub.color) {
        // The colour used least so far, so neighbours in the lists look different.
        const used = (c) => data.subs.filter((s) => s.color === c).length
        sub.color = AVATAR_COLORS.reduce((best, c) => (used(c) < used(best) ? c : best), AVATAR_COLORS[0])
      }
      // Charges already paid (from "paying since" up to today) go into the history straight away.
      sub.loggedThrough = backfill ? addDays(sub.since, -1) : todayStr()
      data.subs.push(sub)
    } else {
      if (old.price !== sub.price || old.currency !== sub.currency) {
        sub.priceHistory = [...(old.priceHistory ?? []), { until: today, price: old.price, currency: old.currency }]
      }
      // "Paying since" moved earlier: log the charges between; moved later: drop the automatic ones before it.
      if (old.since && sub.since < old.since) {
        const end = addDays(old.since, -1)
        for (const d of chargesBetween(sub, sub.since, end > today ? today : end)) {
          if (!data.charges.some((c) => c.subId === sub.id && c.date === d)) data.charges.push(makeCharge(sub, d))
        }
      } else if (old.since && sub.since > old.since) {
        data.charges = data.charges.filter((c) => !(c.subId === sub.id && c.auto && !c.edited && c.date < sub.since))
      }
      Object.assign(old, sub)
    }
    catchUp(today)
    sortCharges()
    save()
    return old?.id ?? sub.id
  }

  function deleteSub(id, { keepCharges = true } = {}) {
    data.subs = data.subs.filter((s) => s.id !== id)
    if (!keepCharges) data.charges = data.charges.filter((c) => c.subId !== id)
    save()
  }

  /** 'pause' | 'resume' | 'cancel' (with `until`: the day access ends) | 'reactivate'. */
  function setStatus(id, action, until) {
    const sub = data.subs.find((s) => s.id === id)
    if (!sub) throw new Error('That subscription no longer exists.')
    const today = todayStr()
    catchUp(today)
    if (action === 'pause') {
      sub.status = 'paused'
      sub.pausedOn = today
    } else if (action === 'resume' || action === 'reactivate') {
      sub.status = 'active'
      sub.until = null
      delete sub.pausedOn
      delete sub.cancelledOn
      sub.loggedThrough = today // nothing is owed for the time it was paused or ended
    } else if (action === 'cancel') {
      const end = until || nextCharge(sub, addDays(today, 1)) || today
      if (!isDay(end)) throw new Error('Enter the day access ends.')
      sub.status = 'cancelled'
      sub.until = end
      sub.cancelledOn = today
    } else throw new Error(`Unknown action ${action}`)
    save()
  }

  // ---------- history ----------

  function updateCharge(id, fields) {
    const c = data.charges.find((x) => x.id === id)
    if (!c) throw new Error('That charge no longer exists.')
    if (fields.amount !== undefined) {
      const a = Number(fields.amount)
      if (!Number.isFinite(a) || a < 0) throw new Error('The amount must be a number.')
      c.amount = Math.round(a * 100) / 100
    }
    if (fields.main !== undefined) {
      if (fields.main === '' || fields.main === null) c.main = convert(c.amount, c.currency, data.settings.mainCurrency, data.rates)
      else {
        const m = Number(fields.main)
        if (!Number.isFinite(m) || m < 0) throw new Error('The amount must be a number.')
        c.main = Math.round(m * 100) / 100
      }
      c.mainCurrency = data.settings.mainCurrency
    } else if (fields.amount !== undefined && c.currency === c.mainCurrency) c.main = c.amount
    if (fields.note !== undefined) c.note = String(fields.note).trim()
    if (isDay(fields.date)) c.date = fields.date
    c.edited = true
    sortCharges()
    save()
  }

  // ---------- one-off purchases ----------

  const sortPurchases = () => data.purchases.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.created ?? 0) - (b.created ?? 0)))

  /** Checks a purchase. amountMain: what the bank charged in the main currency (else converted at today's rate). Refunds are negative. */
  function cleanPurchase(input, old) {
    const name = String(input.name ?? '').trim()
    if (!name) throw new Error('Say what was bought.')
    if (!isDay(input.date)) throw new Error('Enter the date (YYYY-MM-DD).')
    const amount = Math.round(Number(input.amount) * 100) / 100
    if (!Number.isFinite(amount) || Math.abs(amount) > 1e8) throw new Error('The amount must be a number (negative for a refund).')
    const currency = String(input.currency ?? '').toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Pick a currency.')
    const main = data.settings.mainCurrency
    let inMain
    const given = input.amountMain !== undefined && input.amountMain !== null && input.amountMain !== ''
    if (given) {
      inMain = Math.round(Number(input.amountMain) * 100) / 100
      if (!Number.isFinite(inMain)) throw new Error('The amount charged must be a number.')
    } else inMain = currency === main ? amount : convert(amount, currency, main, data.rates)
    return {
      ...(old ?? {}),
      name: name.slice(0, 200),
      date: input.date,
      merchant: String(input.merchant ?? '').trim().slice(0, 200),
      amount,
      currency,
      main: inMain === null ? null : Math.round(inMain * 100) / 100,
      mainCurrency: main,
      mainGiven: given,
      category: String(input.category ?? '').trim() || 'Other',
      payment: String(input.payment ?? '').trim(),
      note: String(input.note ?? '').trim(),
    }
  }

  /** Adds (no id) or changes a purchase; returns its id. */
  function savePurchase(input, { source = 'hand', write = true } = {}) {
    const old = input.id ? data.purchases.find((x) => x.id === input.id) : null
    if (input.id && !old) throw new Error('That purchase no longer exists.')
    const pur = cleanPurchase(input, old)
    const id = old?.id ?? randomUUID()
    if (old) Object.assign(old, pur)
    else data.purchases.push({ ...pur, id, source, created: Date.now() })
    sortPurchases()
    if (write) save()
    return id
  }

  function deletePurchase(id) {
    if (!data.purchases.some((x) => x.id === id)) throw new Error('That purchase no longer exists.')
    data.purchases = data.purchases.filter((x) => x.id !== id)
    save()
  }

  // ---------- reminders ----------

  const sortReminders = () => data.reminders.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0))

  /** Checks a reminder: title, due (local date and time), every (minutes between nags), repeat, heavy. */
  function cleanReminder(input, old) {
    const title = String(input.title ?? '').trim()
    if (!title) throw new Error('The reminder needs a title.')
    const due = toDateTime(input.due)
    if (!due) throw new Error('Enter when it is due (date and time).')
    const every = Math.trunc(Number(input.every ?? old?.every ?? 5))
    if (!(every >= 1 && every <= 240)) throw new Error('"Every" must be from 1 to 240 minutes.')
    const repeat = String(input.repeat ?? old?.repeat ?? 'none')
    if (!REPEATS[repeat]) throw new Error('Repeat must be once, daily, weekly, monthly or yearly.')
    return {
      ...(old ?? {}),
      title: title.slice(0, 200),
      note: String(input.note ?? old?.note ?? '').trim().slice(0, 2000),
      due,
      every,
      repeat,
      heavy: input.heavy === undefined ? (old?.heavy ?? true) : !!input.heavy,
      subId: input.subId === undefined ? (old?.subId ?? null) : input.subId || null,
    }
  }

  /** Adds (no id) or changes a reminder; a changed due time starts it afresh. Returns its id. */
  function saveReminder(input, { source = 'hand' } = {}) {
    const old = input.id ? data.reminders.find((r) => r.id === input.id) : null
    if (input.id && !old) throw new Error('That reminder no longer exists.')
    const r = cleanReminder(input, old)
    const id = old?.id ?? randomUUID()
    if (old) {
      if (old.due !== r.due) Object.assign(r, { done: false, doneAt: null, snoozedUntil: null, lastNotified: null })
      Object.assign(old, r)
    } else data.reminders.push({ ...r, id, done: false, doneAt: null, snoozedUntil: null, lastNotified: null, created: Date.now(), source, history: [] })
    sortReminders()
    save()
    return id
  }

  function deleteReminder(id) {
    if (!data.reminders.some((r) => r.id === id)) throw new Error('That reminder no longer exists.')
    data.reminders = data.reminders.filter((r) => r.id !== id)
    save()
  }

  /** Marks it done; a repeating one moves on to its next time instead. */
  function completeReminder(id) {
    const r = data.reminders.find((x) => x.id === id)
    if (!r) throw new Error('That reminder no longer exists.')
    const now = nowLocal()
    r.history = [...(r.history ?? []), now].slice(-50)
    const next = nextRepeat(r.due, r.repeat, now)
    if (next) Object.assign(r, { due: next, snoozedUntil: null, lastNotified: null })
    else Object.assign(r, { done: true, doneAt: now, snoozedUntil: null })
    sortReminders()
    save()
    return r
  }

  /** Quiet for `minutes` (or until a given local date-time); it nags again after. */
  function snoozeReminder(id, minutes, until) {
    const r = data.reminders.find((x) => x.id === id)
    if (!r) throw new Error('That reminder no longer exists.')
    const when = until ? toDateTime(until) : addMinutes(nowLocal(), Math.max(1, Math.trunc(Number(minutes) || 10)))
    if (!when) throw new Error('Snooze until when?')
    Object.assign(r, { snoozedUntil: when, lastNotified: null })
    save()
    return r
  }

  function reopenReminder(id) {
    const r = data.reminders.find((x) => x.id === id)
    if (!r) throw new Error('That reminder no longer exists.')
    Object.assign(r, { done: false, doneAt: null, snoozedUntil: null, lastNotified: null })
    save()
  }

  /** The nag loop records when it last reminded (not written to disk each time: only on the next save). */
  function markReminded(ids, at = Date.now()) {
    for (const r of data.reminders) if (ids.includes(r.id)) r.lastNotified = at
  }

  function deleteCharge(id) {
    data.charges = data.charges.filter((c) => c.id !== id)
    save()
  }

  /** An extra charge outside the schedule (a one-off, a top-up…). */
  /** A payment as given (by hand, or from a statement): amountMain is what the bank charged in the main currency, if known. */
  function givenCharge(sub, { date, amount, amountMain, note }, source) {
    if (!isDay(date)) throw new Error('Enter the date.')
    const a = Number(amount)
    if (!Number.isFinite(a) || a < 0) throw new Error('The amount must be a number.')
    const extra = { auto: false, note: String(note ?? '').trim(), ...(source ? { source } : {}) }
    if (amountMain !== undefined && amountMain !== null && amountMain !== '') {
      const m = Number(amountMain)
      if (!Number.isFinite(m) || m < 0) throw new Error('The amount must be a number.')
      Object.assign(extra, { main: Math.round(m * 100) / 100, mainCurrency: data.settings.mainCurrency })
    }
    return makeCharge({ ...sub, price: Math.round(a * 100) / 100 }, date, extra)
  }

  function addCharge(subId, c) {
    const sub = data.subs.find((s) => s.id === subId)
    if (!sub) throw new Error('That subscription no longer exists.')
    data.charges.push(givenCharge(sub, c))
    sortCharges()
    save()
  }

  /**
   * Makes a subscription's payments between `from` and `to` exactly `list` (e.g. from a bank statement): the ones logged there are
   * replaced. Payments outside the period stay.
   */
  function setPayments(subId, from, to, list) {
    const sub = data.subs.find((s) => s.id === subId)
    if (!sub) throw new Error('That subscription no longer exists.')
    if (!isDay(from) || !isDay(to) || from > to) throw new Error('The period needs a start and an end date (YYYY-MM-DD).')
    const made = list.map((c) => {
      if (!(c.date >= from && c.date <= to)) throw new Error(`The payment of ${c.date} is outside ${from} – ${to}.`)
      return givenCharge(sub, c, 'statement')
    })
    data.charges = data.charges.filter((c) => !(c.subId === subId && c.date >= from && c.date <= to)).concat(made)
    sortCharges()
    save()
  }

  // ---------- settings, rates, reminders ----------

  function saveSettings(s) {
    const next = { ...data.settings }
    if (s.mainCurrency !== undefined) {
      if (!CURRENCIES.includes(s.mainCurrency)) throw new Error('Unknown currency.')
      next.mainCurrency = s.mainCurrency
    }
    for (const k of ['remindDays', 'remindDaysLong', 'quietBefore']) {
      if (s[k] === undefined) continue
      const n = Math.trunc(Number(s[k]))
      const max = k === 'quietBefore' ? 23 : 60
      if (!(n >= 0 && n <= max)) throw new Error(`That number must be from 0 to ${max}.`)
      next[k] = n
    }
    if (s.budget !== undefined) {
      if (s.budget === '' || s.budget === null) next.budget = null
      else {
        const b = Number(s.budget)
        if (!Number.isFinite(b) || b <= 0) throw new Error('The budget must be a positive number (or empty for none).')
        next.budget = Math.round(b * 100) / 100
      }
    }
    for (const k of ['remindOnDay', 'startWithWindows', 'trayHintShown']) if (s[k] !== undefined) next[k] = !!s[k]
    if (s.ownerName !== undefined) next.ownerName = String(s.ownerName ?? '').trim().slice(0, 60)
    if (s.aiModel !== undefined) {
      const m = String(s.aiModel ?? '').trim()
      if (m && !/^[\w.:\-]{2,100}$/.test(m)) throw new Error('That is not a model id.')
      next.aiModel = m
    }
    data.settings = next
    save()
    return next
  }

  function setRates(rates) {
    data.rates = rates
    // Charges logged while a rate was missing get their converted amount now.
    for (const c of [...data.charges, ...data.purchases]) if (c.main === null && c.mainCurrency) c.main = convert(c.amount, c.currency, c.mainCurrency, rates)
    save()
  }

  function markNotified(keys) {
    const now = Date.now()
    for (const k of keys) data.notified[k] = now
    // Keys older than 90 days are of no use any more.
    for (const [k, t] of Object.entries(data.notified)) if (now - t > 90 * 86400000) delete data.notified[k]
    save()
  }

  function replaceAll(d) {
    if (!d || !Array.isArray(d.subs) || !Array.isArray(d.charges)) throw new Error('That file is not an Outflow export.')
    data = { ...empty(), ...d, settings: { ...DEFAULT_SETTINGS, ...d.settings }, remote: data.remote, secrets: data.secrets } // the phone stays signed in
    catchUp()
    save()
  }

  return {
    get: () => data,
    dir,
    file,
    save,
    catchUp: (today) => {
      const n = catchUp(today)
      if (n) save()
      return n
    },
    saveSub,
    deleteSub,
    setStatus,
    updateCharge,
    deleteCharge,
    addCharge,
    savePurchase,
    deletePurchase,
    saveReminder,
    deleteReminder,
    completeReminder,
    snoozeReminder,
    reopenReminder,
    markReminded,
    validateReminder: (input) => {
      const old = input.id ? data.reminders.find((r) => r.id === input.id) : null
      if (input.id && !old) throw new Error(`No reminder has the id ${input.id}.`)
      return cleanReminder(input, old)
    },
    setPayments,
    saveSettings,
    setRates,
    markNotified,
    /** The checks saveSub makes, without saving: the cleaned subscription, or an error. */
    validateSub: (input) => {
      const old = input.id ? data.subs.find((s) => s.id === input.id) : null
      if (input.id && !old) throw new Error(`No subscription has the id ${input.id}.`)
      return clean(input, old)
    },
    validatePurchase: (input) => {
      const old = input.id ? data.purchases.find((x) => x.id === input.id) : null
      if (input.id && !old) throw new Error(`No purchase has the id ${input.id}.`)
      return cleanPurchase(input, old)
    },
    /**
     * A copy of some subscriptions (null: did not exist), all their payments, some purchases, and the settings: what restore()
     * puts back.
     */
    snapshot: (subIds, purchaseIds = [], reminderIds = []) => ({
      reminders: Object.fromEntries(reminderIds.map((id) => [id, structuredClone(data.reminders.find((r) => r.id === id) ?? null)])),
      subs: Object.fromEntries(subIds.map((id) => [id, structuredClone(data.subs.find((s) => s.id === id) ?? null)])),
      charges: Object.fromEntries(subIds.map((id) => [id, structuredClone(data.charges.filter((c) => c.subId === id))])),
      purchases: Object.fromEntries(purchaseIds.map((id) => [id, structuredClone(data.purchases.find((x) => x.id === id) ?? null)])),
      settings: structuredClone(data.settings),
    }),
    /** Puts a snapshot back (an undo). `created`: subscriptions and purchases added since, which are removed (with their payments). */
    restore: (snap, created = [], createdPurchases = [], createdReminders = []) => {
      const rids = new Set([...Object.keys(snap.reminders ?? {}), ...createdReminders])
      data.reminders = data.reminders.filter((r) => !rids.has(r.id))
      for (const r of Object.values(snap.reminders ?? {})) if (r) data.reminders.push(r)
      sortReminders()
      const ids = new Set([...Object.keys(snap.subs), ...created])
      data.subs = data.subs.filter((s) => !ids.has(s.id))
      for (const [id, sub] of Object.entries(snap.subs)) if (sub) data.subs.push(sub)
      data.charges = data.charges.filter((c) => !ids.has(c.subId))
      for (const list of Object.values(snap.charges)) data.charges.push(...list)
      const pids = new Set([...Object.keys(snap.purchases ?? {}), ...createdPurchases])
      data.purchases = data.purchases.filter((x) => !pids.has(x.id))
      for (const pur of Object.values(snap.purchases ?? {})) if (pur) data.purchases.push(pur)
      if (snap.settings) data.settings = { ...snap.settings, startWithWindows: data.settings.startWithWindows }
      sortCharges()
      sortPurchases()
      save()
    },
    secret: (name) => String(data.secrets?.[name] ?? ''),
    setSecret: (name, value) => {
      data.secrets = { ...(data.secrets ?? {}), [name]: String(value ?? '').trim() }
      if (!data.secrets[name]) delete data.secrets[name]
      save()
    },
    setRemote: (patch) => {
      data.remote = { ...data.remote, ...patch }
      save()
    },
    replaceAll,
  }
}
