// The assistant: chats with the model chosen in Settings › Assistant (Claude Sonnet 5.6 through Claude Code by default, see
// claude.mjs; or a Venice model, see venice.mjs) that reads the app's data and proposes changes.
// Chats, their messages and the proposals live in chats.json beside data.json; pictures sent in a chat in images/.
// The assistant never changes data itself: propose_changes makes a proposal, shown as a card in the chat; the user applies all or part of it
// (the affected subscriptions are snapshotted first, so it can be undone) or discards it.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addDays, chargeInMain, chargesBetween, convert, cycleLabel, daysBetween, isCounted, isDay, LOCALE, money, monthStart, nextCharge, perMonth, stateOf, todayStr, UNITS, upcomingBetween } from './core.mjs'
import { MODEL, runClaude } from './claude.mjs'
import { runVenice } from './venice.mjs'
import { isActiveReminder, nowLocal, REPEATS, toDateTime } from './core.mjs'

const PROMPT = join(dirname(fileURLToPath(import.meta.url)), 'assistant-prompt.md')
const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
export const MAX_IMAGES = 10
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const isImageFile = (name) => /^[0-9a-f]{40}\.(png|jpg|webp|gif)$/.test(name)
export const imageType = (name) => Object.entries(IMAGE_TYPES).find(([, ext]) => name.endsWith(`.${ext}`))?.[0] ?? 'application/octet-stream'

const OPS = ['add_subscription', 'update_subscription', 'set_status', 'delete_subscription', 'add_payment', 'update_payment', 'remove_payment', 'set_payments', 'add_purchases', 'update_purchase', 'remove_purchase', 'add_reminder', 'update_reminder', 'remove_reminder', 'update_settings']
export const MAX_FILE_CHARS = 1_500_000 // per message, all files together (a year of bank transactions is far less)

const dayText = (d) => {
  const [y, m, dd] = d.split('-').map(Number)
  return new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(y, m - 1, dd))
}

/** run: a stand-in for the model runner (tests); the real one is runClaude (claude.mjs), or runVenice (venice.mjs) on a Venice model. */
/** The model the assistant uses now: Settings › Assistant (a Claude model on the subscription, or a Venice model). */
export const currentModel = (store) => store.get().settings.aiModel || MODEL
export const isClaudeModel = (id) => /^claude-/.test(String(id))

export function createAssistant({ store, dir, apiBase, emit, run: runReply = runClaude, venice = runVenice }) {
  const file = join(dir, 'chats.json')
  const imagesDir = join(dir, 'images')
  const filesDir = join(dir, 'files')
  mkdirSync(imagesDir, { recursive: true })
  mkdirSync(filesDir, { recursive: true })
  let db = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { chats: [], messages: [], proposals: [], next: 1 }
  const save = () => {
    writeFileSync(`${file}.tmp`, JSON.stringify(db))
    renameSync(`${file}.tmp`, file)
  }
  const nextId = () => db.next++
  const now = () => Date.now()
  const running = new Map() // chatId → { controller, proposals: [] }

  // ---------- chats ----------

  const chatSummary = (c) => ({ id: c.id, title: c.title, updated: c.updated, running: running.has(c.id) })
  const listChats = () => db.chats.slice().sort((a, b) => b.updated - a.updated).map(chatSummary)
  const findChat = (id) => db.chats.find((c) => c.id === Number(id))

  function newChat() {
    const c = { id: nextId(), title: 'New chat', sessionId: null, created: now(), updated: now() }
    db.chats.push(c)
    save()
    return chatSummary(c)
  }
  function getChat(id) {
    const c = findChat(id)
    if (!c) throw new Error('That chat no longer exists.')
    return { chat: chatSummary(c), messages: db.messages.filter((m) => m.chatId === c.id), proposals: db.proposals.filter((p) => p.chatId === c.id).map(publicProposal) }
  }
  function renameChat(id, title) {
    const c = findChat(id)
    if (!c) throw new Error('That chat no longer exists.')
    c.title = String(title).trim().slice(0, 80) || 'Chat'
    save()
  }
  function deleteChat(id) {
    if (running.has(Number(id))) throw new Error('The assistant is still answering in that chat: stop it first.')
    db.chats = db.chats.filter((c) => c.id !== Number(id))
    db.messages = db.messages.filter((m) => m.chatId !== Number(id))
    db.proposals = db.proposals.filter((p) => p.chatId !== Number(id))
    save()
  }

  function addMessage(chatId, role, content, extra = {}) {
    const m = { id: nextId(), chatId, role, content, images: [], tools: [], proposals: [], error: null, at: now(), ...extra }
    db.messages.push(m)
    const c = findChat(chatId)
    if (c) c.updated = now()
    save()
    return m
  }

  /** Checks and stores pictures sent as { type, data (base64) }. */
  function saveImages(list) {
    if (!Array.isArray(list) || !list.length) return []
    if (list.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} pictures per message.`)
    return list.map((img) => {
      const ext = IMAGE_TYPES[img?.type]
      if (!ext) throw new Error('Pictures must be PNG, JPEG, WebP or GIF.')
      const bytes = Buffer.from(String(img.data ?? ''), 'base64')
      if (!bytes.length) throw new Error('A picture was empty.')
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error('A picture is too large (8 MB at most).')
      const name = `${createHash('sha1').update(bytes).digest('hex')}.${ext}`
      if (!existsSync(join(imagesDir, name))) writeFileSync(join(imagesDir, name), bytes)
      return { file: name, mediaType: img.type, data: bytes.toString('base64') }
    })
  }
  const imagePath = (name) => (isImageFile(name) && existsSync(join(imagesDir, name)) ? join(imagesDir, name) : null)

  /** Checks and stores text files sent as { name, text } (CSV, TSV, TXT…). Returns [{ file, name, lines, text }]. */
  function saveFiles(list) {
    if (!Array.isArray(list) || !list.length) return []
    if (list.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} files per message.`)
    const total = list.reduce((n, f) => n + String(f?.text ?? '').length, 0)
    if (total > MAX_FILE_CHARS) throw new Error(`The files are too long (${Math.round(total / 1000)}k characters; at most ${MAX_FILE_CHARS / 1000}k per message). Split them over several messages.`)
    return list.map((f) => {
      const text = String(f?.text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
      if (!text.trim()) throw new Error(`"${f?.name ?? 'A file'}" is empty.`)
      if (/\u0000/.test(text)) throw new Error(`"${f?.name ?? 'A file'}" is not a text file.`)
      const name = String(f?.name ?? 'file.txt').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120)
      const file = `${createHash('sha1').update(text).digest('hex')}.txt`
      if (!existsSync(join(filesDir, file))) writeFileSync(join(filesDir, file), text)
      return { file, name, lines: text.split('\n').filter((l) => l.trim()).length, text }
    })
  }

  // ---------- what the assistant is told each time ----------

  function subLine(s, today, d) {
    const nx = nextCharge(s, today)
    const pm = convert(perMonth(s), s.currency, d.settings.mainCurrency, d.rates)
    return [
      `- id ${s.id} · **${s.name}**: ${money(s.price, s.currency)} ${cycleLabel(s)}`,
      pm !== null && s.currency !== d.settings.mainCurrency ? ` (≈ ${money(pm, d.settings.mainCurrency)}/month)` : '',
      ` · state ${stateOf(s, today)}`,
      nx ? ` · next payment ${nx}` : '',
      ` · since ${s.since}`,
      s.until ? ` · until ${s.until}` : '',
      s.category ? ` · ${s.category}` : '',
      s.payment ? ` · paid with ${s.payment}` : '',
    ].join('')
  }

  function reminderSummary(d) {
    const open = (d.reminders ?? []).filter((r) => !r.done)
    if (!open.length) return 'none set'
    const now = nowLocal()
    const waiting = open.filter((r) => isActiveReminder(r, now)).length
    return `${open.length} open${waiting ? ` (${waiting} due now and nagging)` : ''}, next: ${open.filter((r) => r.due > now)[0]?.title ?? '—'}`
  }

  function purchaseSummary(d, today) {
    const list = d.purchases ?? []
    if (!list.length) return 'none yet'
    const year = list.filter((x) => x.date.startsWith(today.slice(0, 4)))
    const total = year.reduce((n, x) => n + (chargeInMain(x, d.settings.mainCurrency, d.rates) ?? 0), 0)
    return `${list.length} logged, ${year.length} this year (${money(total, d.settings.mainCurrency)}), from ${list[0].date} to ${list.at(-1).date}`
  }

  function systemPrompt() {
    const d = store.get()
    const today = todayStr()
    const subs = d.subs.slice().sort((a, b) => a.name.localeCompare(b.name))
    return `${readFileSync(PROMPT, 'utf8')}

## Right now
- Today is ${dayText(today)} (${today}).
- Main currency: ${d.settings.mainCurrency}. Exchange rates of ${d.rates?.date ?? 'never (offline so far)'}.
- Reminders: ${d.settings.remindDays} days before monthly-type payments, ${d.settings.remindDaysLong} before yearly ones${d.settings.budget ? `. Monthly budget: ${money(d.settings.budget, d.settings.mainCurrency)}` : ''}.
- Right now it is ${nowLocal().replace('T', ' ')} (the user's local time, ${Intl.DateTimeFormat().resolvedOptions().timeZone}).${d.settings.ownerName ? `\n- The user's name is ${d.settings.ownerName}.` : ''}
- Reminders: ${reminderSummary(d)}. Use list_reminders to see them.
- One-off purchases (the Purchases tab): ${purchaseSummary(d, today)}. Use list_purchases to see them.
- ${subs.length} subscriptions (${d.charges.length} payments logged):
${subs.map((s) => subLine(s, today, d)).join('\n') || '(none yet)'}
`
  }

  // ---------- tools ----------

  const subFields = {
    name: { type: 'string' },
    price: { type: 'number', description: 'Price per charge, in `currency`.' },
    currency: { type: 'string', description: 'ISO code, e.g. EUR, USD, GBP.' },
    every: { type: 'integer', minimum: 1, description: 'Charges every N units (default 1).' },
    unit: { type: 'string', enum: Object.keys(UNITS) },
    next_payment: { type: 'string', description: 'YYYY-MM-DD: the next charge (or any charge date of the schedule).' },
    paying_since: { type: 'string', description: 'YYYY-MM-DD: the first payment. Earlier payments from then up to today are logged automatically.' },
    free_trial: { type: 'boolean', description: 'Currently a free trial: the first payment is next_payment.' },
    category: { type: 'string' },
    paid_with: { type: 'string' },
    remind_days: { type: ['integer', 'null'], description: 'Days before each payment for the reminder; null = the default.' },
    manage_url: { type: 'string' },
    notes: { type: 'string' },
  }
  const purchaseFields = {
    date: { type: 'string', description: 'YYYY-MM-DD' },
    name: { type: 'string', description: 'What was bought, plainly ("Trading cards", "Laptop charger").' },
    merchant: { type: 'string', description: 'Where / who was paid ("Amazon", "A seller, via a bank transfer").' },
    amount: { type: 'number', description: 'In `currency`; negative for a refund.' },
    currency: { type: 'string' },
    amount_main: { type: ['number', 'null'], description: 'What the bank charged in the main currency, when known and the currency differs (fees included).' },
    category: { type: 'string' },
    paid_with: { type: 'string' },
    note: { type: 'string' },
  }
  const TOOLS = [
    {
      name: 'get_overview',
      description: 'Totals in the main currency: cost per month and year of what is still charging, the next 30 days, paid this month and this year, the budget, exchange rates for the currencies in use, and the settings.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'list_subscriptions',
      description: 'Every subscription with all its fields, its state, next payment, cost per month in the main currency, and how many payments are logged.',
      inputSchema: { type: 'object', properties: { include_ended: { type: 'boolean', description: 'Also ended ones (default true).' } } },
    },
    {
      name: 'list_payments',
      description: 'Logged payments, newest first. Filter by subscription and/or dates.',
      inputSchema: {
        type: 'object',
        properties: { subscription_id: { type: 'string' }, from: { type: 'string', description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'YYYY-MM-DD' }, limit: { type: 'integer', description: 'Default 100, at most 500.' } },
      },
    },
    {
      name: 'list_purchases',
      description: 'One-off purchases (not subscriptions) from the Purchases tab, newest first. Filter by dates, category or text.',
      inputSchema: {
        type: 'object',
        properties: { from: { type: 'string', description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'YYYY-MM-DD' }, category: { type: 'string' }, search: { type: 'string' }, limit: { type: 'integer', description: 'Default 200, at most 1000.' } },
      },
    },
    {
      name: 'list_reminders',
      description: 'Reminders (open ones first, then the 20 most recently done): title, due, heavy, every_minutes, repeat, note, state (scheduled, nagging, snoozed, done).',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'propose_changes',
      description:
        'Proposes changes to the data. Nothing changes until the user applies the proposal in the app (all of it or part of it); they can undo it afterwards. Put every change for one task in one proposal. ' +
        'Ops: add_subscription (name, price, next_payment required; currency defaults to the main one, every 1, unit month; optional `ref` like "new1" so later changes in the same proposal can use it as subscription_id), ' +
        'update_subscription (id + the fields to change), set_status (id, action: pause | resume | cancel | reactivate; `until` = the day access ends when cancelling, default the next payment), ' +
        'delete_subscription (id, remove_payments: also delete its logged payments; prefer set_status cancel for something he stopped paying), ' +
        'add_payment (subscription_id, date, amount in the subscription currency, note), update_payment (id, and date / amount / amount_main = what the bank charged in the main currency / note), remove_payment (id), ' +
        'set_payments (subscription_id, from, to, payments: makes its payments in that period exactly this list, replacing what was logged there; use it to bring a whole period in line with a statement or CSV), ' +
        'add_subscription can also take `payments` (every real payment up to today, e.g. from a CSV): they are logged instead of the automatic past payments, and paying_since defaults to the earliest one. ' +
        'add_purchases (purchases: a list of one-off purchases for the Purchases tab, each with date, name, merchant, amount, currency, amount_main, category, paid_with, note; one change for the whole list), update_purchase (id + the fields to change), remove_purchase (id), ' +
        'add_reminder (title, due "YYYY-MM-DD HH:MM" local time, heavy default true, every_minutes default 5, repeat, note, subscription_id optional), update_reminder (id + fields), remove_reminder (id), ' +
        'update_settings (budget: per month in the main currency or null, main_currency, remind_days, remind_days_long). ' +
        'set_status and delete_subscription may use the `ref` of a subscription added earlier in the same proposal (e.g. to add one that already ended).',
      inputSchema: {
        type: 'object',
        required: ['summary', 'changes'],
        properties: {
          summary: { type: 'string', description: 'One line: what this proposal does and why.' },
          changes: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['op'],
              properties: {
                op: { type: 'string', enum: OPS },
                id: { type: 'string', description: 'The subscription (or, for update_payment/remove_payment, the payment) to change.' },
                ref: { type: 'string' },
                subscription_id: { type: 'string' },
                ...subFields,
                action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'reactivate'] },
                until: { type: 'string' },
                from: { type: 'string', description: 'set_payments: first day of the period (YYYY-MM-DD).' },
                to: { type: 'string', description: 'set_payments: last day of the period (YYYY-MM-DD).' },
                merchant: { type: 'string' },
                title: { type: 'string', description: 'add_reminder / update_reminder: what to do, short and clear.' },
                due: { type: 'string', description: 'add_reminder / update_reminder: local date and time, "YYYY-MM-DD HH:MM".' },
                every_minutes: { type: 'integer', minimum: 1, maximum: 240, description: 'Heavy reminders: minutes between nags (default 5).' },
                heavy: { type: 'boolean', description: 'true (default): nags every every_minutes until marked done; false: one notification.' },
                repeat: { type: 'string', enum: Object.keys(REPEATS), description: 'none (default), day, week, month, year.' },
                purchases: { type: 'array', description: 'add_purchases: the purchases.', items: { type: 'object', required: ['date', 'name', 'amount'], properties: purchaseFields } },
                payments: {
                  type: 'array',
                  description: 'add_subscription / set_payments: the real payments (e.g. from a bank statement or CSV).',
                  items: { type: 'object', required: ['date', 'amount'], properties: { date: { type: 'string' }, amount: { type: 'number', description: 'In the subscription currency.' }, amount_main: { type: ['number', 'null'], description: 'What the bank charged in the main currency, when it differs.' }, note: { type: 'string' } } },
                },
                remove_payments: { type: 'boolean' },
                date: { type: 'string' },
                amount: { type: 'number' },
                amount_main: { type: ['number', 'null'] },
                note: { type: 'string' },
                budget: { type: ['number', 'null'] },
                main_currency: { type: 'string' },
                remind_days_long: { type: 'integer' },
              },
            },
          },
        },
      },
    },
  ]

  const r2 = (n) => (n === null || n === undefined ? null : Math.round(n * 100) / 100)

  function overview() {
    const d = store.get()
    const t = todayStr()
    const main = d.settings.mainCurrency
    const inMain = (a, c) => convert(a, c, main, d.rates)
    let monthly = 0
    for (const s of d.subs) if (isCounted(s, t)) monthly += inMain(perMonth(s), s.currency) ?? 0
    const upcoming = []
    for (const s of d.subs) for (const date of upcomingBetween(s, t, addDays(t, 29))) upcoming.push({ date, name: s.name, amount: s.price, currency: s.currency })
    upcoming.sort((a, b) => (a.date < b.date ? -1 : 1))
    const paid = (from) => r2(d.charges.filter((c) => c.date >= from && c.date <= t).reduce((n, c) => n + (chargeInMain(c, main, d.rates) ?? 0), 0))
    const currencies = [...new Set(d.subs.map((s) => s.currency))].filter((c) => c !== main)
    return {
      today: t,
      main_currency: main,
      per_month: r2(monthly),
      per_year: r2(monthly * 12),
      next_30_days: { total: r2(upcoming.reduce((n, u) => n + (inMain(u.amount, u.currency) ?? 0), 0)), payments: upcoming },
      paid_this_month: paid(monthStart(t)),
      paid_this_year: paid(`${t.slice(0, 4)}-01-01`),
      one_off_purchases_this_year: r2((d.purchases ?? []).filter((x) => x.date.startsWith(t.slice(0, 4))).reduce((n, x) => n + (chargeInMain(x, main, d.rates) ?? 0), 0)),
      budget_per_month: d.settings.budget,
      rates: { date: d.rates?.date ?? null, ...Object.fromEntries(currencies.map((c) => [`1 ${c}`, r2(inMain(1, c))])) },
      settings: { remind_days: d.settings.remindDays, remind_days_long: d.settings.remindDaysLong, remind_on_day: d.settings.remindOnDay },
    }
  }

  function subscriptionsList(includeEnded = true) {
    const d = store.get()
    const t = todayStr()
    return d.subs
      .filter((s) => includeEnded || stateOf(s, t) !== 'ended')
      .map((s) => {
        const logged = d.charges.filter((c) => c.subId === s.id)
        return {
          id: s.id,
          name: s.name,
          price: s.price,
          currency: s.currency,
          every: s.every,
          unit: s.unit,
          cycle: cycleLabel(s),
          state: stateOf(s, t),
          next_payment: nextCharge(s, t),
          paying_since: s.since,
          until: s.until ?? null,
          free_trial: !!s.trial,
          category: s.category,
          paid_with: s.payment,
          remind_days: s.remindDays,
          manage_url: s.url,
          notes: s.notes,
          per_month_main: r2(convert(perMonth(s), s.currency, d.settings.mainCurrency, d.rates)),
          payments_logged: logged.length,
          last_payment: logged.at(-1)?.date ?? null,
          price_history: s.priceHistory ?? [],
        }
      })
  }

  function remindersList() {
    const d = store.get()
    const now = nowLocal()
    const all = d.reminders ?? []
    const shape = (r) => ({
      id: r.id,
      title: r.title,
      due: r.due.replace('T', ' '),
      heavy: r.heavy,
      every_minutes: r.every,
      repeat: r.repeat,
      note: r.note,
      subscription: r.subId ? (d.subs.find((x) => x.id === r.subId)?.name ?? null) : null,
      state: r.done ? 'done' : isActiveReminder(r, now) ? 'nagging' : r.due <= now ? 'snoozed' : 'scheduled',
      ...(r.done ? { done_at: r.doneAt?.replace('T', ' ') } : {}),
    })
    return [...all.filter((r) => !r.done).map(shape), ...all.filter((r) => r.done).sort((a, b) => (a.doneAt < b.doneAt ? 1 : -1)).slice(0, 20).map(shape)]
  }

  function purchasesList({ from, to, category, search, limit } = {}) {
    const d = store.get()
    const main = d.settings.mainCurrency
    const n = Math.min(1000, Math.max(1, Number(limit) || 200))
    const q = String(search ?? '').toLowerCase()
    return (d.purchases ?? [])
      .filter((x) => (!from || x.date >= from) && (!to || x.date <= to) && (!category || x.category.toLowerCase() === String(category).toLowerCase()) && (!q || `${x.name} ${x.merchant} ${x.note}`.toLowerCase().includes(q)))
      .slice(-n)
      .reverse()
      .map((x) => ({ id: x.id, date: x.date, name: x.name, merchant: x.merchant, amount: x.amount, currency: x.currency, amount_main: r2(chargeInMain(x, main, d.rates)), category: x.category, paid_with: x.payment, note: x.note }))
  }

  function paymentsList({ subscription_id, from, to, limit } = {}) {
    const d = store.get()
    const main = d.settings.mainCurrency
    const n = Math.min(500, Math.max(1, Number(limit) || 100))
    const list = d.charges.filter((c) => (!subscription_id || c.subId === subscription_id) && (!from || c.date >= from) && (!to || c.date <= to)).slice(-n).reverse()
    return list.map((c) => ({ id: c.id, date: c.date, subscription_id: c.subId, name: c.name, amount: c.amount, currency: c.currency, amount_main: r2(chargeInMain(c, main, d.rates)), note: c.note ?? '', logged: c.edited ? 'edited' : c.auto ? 'automatic' : c.source === 'statement' ? 'statement' : 'by hand' }))
  }

  // ---------- proposals ----------

  /** A tool's subscription fields → the store's. */
  function toInput(a) {
    const m = {}
    const map = { name: 'name', price: 'price', currency: 'currency', every: 'every', unit: 'unit', next_payment: 'anchor', paying_since: 'since', free_trial: 'trial', category: 'category', paid_with: 'payment', remind_days: 'remindDays', manage_url: 'url', notes: 'notes' }
    for (const [k, v] of Object.entries(map)) if (a[k] !== undefined) m[v] = a[k]
    if (typeof m.currency === 'string') m.currency = m.currency.toUpperCase()
    return m
  }
  /** add_subscription's fields for the store: defaults, a trial starts paying at next_payment, real payments set paying_since. */
  function addInput(a, main) {
    const input = { currency: main, every: 1, unit: 'month', ...toInput(a) }
    if (a.free_trial) input.since = a.next_payment
    else if (Array.isArray(a.payments) && a.payments.length && !a.paying_since) input.since = a.payments.map((p) => p.date).sort()[0]
    return input
  }
  const storeForm = (s) => ({ id: s.id, name: s.name, price: s.price, currency: s.currency, every: s.every, unit: s.unit, anchor: s.anchor, since: s.since, trial: s.trial, category: s.category, payment: s.payment, remindDays: s.remindDays, url: s.url, notes: s.notes, color: s.color })

  /** Checks a list of real payments and describes it: { total, earliest, lines }. */
  function checkPayments(list, currency, main, { from, to } = {}) {
    if (!Array.isArray(list) || !list.length) throw new Error('payments must be a non-empty list of { date, amount }')
    const t = todayStr()
    const sorted = list.slice().sort((a, b) => (a.date < b.date ? -1 : 1))
    for (const p of sorted) {
      if (!isDay(p.date)) throw new Error(`payment date "${p.date}" is not YYYY-MM-DD`)
      if (p.date > t) throw new Error(`payment of ${p.date} is in the future: only payments already made`)
      if (from && (p.date < from || p.date > to)) throw new Error(`payment of ${p.date} is outside ${from} – ${to}`)
      if (!(Number(p.amount) >= 0)) throw new Error(`payment of ${p.date} needs an amount`)
    }
    const dupes = sorted.filter((p, i) => i && p.date === sorted[i - 1].date && Number(p.amount) === Number(sorted[i - 1].amount) && (p.note ?? '') === (sorted[i - 1].note ?? ''))
    if (dupes.length) throw new Error(`the same payment is listed twice (${dupes[0].date}); if there really were two, add a note to tell them apart`)
    return {
      total: sorted.reduce((n, p) => n + Number(p.amount), 0),
      earliest: sorted[0].date,
      lines: sorted.map((p) => `${dayText(p.date)} · ${money(Number(p.amount), currency)}${p.amount_main !== undefined && p.amount_main !== null && currency !== main ? ` (charged ${money(Number(p.amount_main), main)})` : ''}${p.note ? ` · ${p.note}` : ''}`),
    }
  }

  /** Checks one change and describes it for the card ({ label, details? }). Throws with what is wrong (the assistant then fixes it). */
  function describe(ch, refs) {
    const r = describeOne(ch, refs)
    return typeof r === 'string' ? { label: r } : r
  }

  function describeOne(ch, refs) {
    const d = store.get()
    const t = todayStr()
    const main = d.settings.mainCurrency
    const sub = (id) => {
      const s = d.subs.find((x) => x.id === id)
      if (!s) throw new Error(`no subscription has the id "${id}"`)
      return s
    }
    const charge = (id) => {
      const c = d.charges.find((x) => x.id === id)
      if (!c) throw new Error(`no payment has the id "${id}"`)
      return c
    }
    switch (ch.op) {
      case 'add_subscription': {
        const s = store.validateSub(addInput(ch, main))
        if (d.subs.some((x) => x.name.toLowerCase() === s.name.toLowerCase() && stateOf(x, t) !== 'ended')) throw new Error(`"${s.name}" already exists: use update_subscription (or give the new one a different name)`)
        if (ch.ref) refs[ch.ref] = { name: s.name, currency: s.currency }
        const head = `Add **${s.name}**: ${money(s.price, s.currency)} ${cycleLabel(s)}, next payment ${dayText(nextCharge(s, t) ?? s.anchor)}${s.trial ? ' (free trial until then)' : ''}`
        const tail = `${s.category ? ` · ${s.category}` : ''}${s.payment ? ` · ${s.payment}` : ''}`
        if (ch.payments !== undefined) {
          const h = checkPayments(ch.payments, s.currency, main)
          return { label: `${head}, with its ${h.lines.length} real payment${h.lines.length === 1 ? '' : 's'} since ${dayText(h.earliest)} (${money(h.total, s.currency)})${tail}`, details: h.lines }
        }
        const past = s.since <= t ? chargesBetween(s, s.since, t).length : 0
        return `${head}${past ? `, paying since ${dayText(s.since)}: ${past} earlier payment${past === 1 ? '' : 's'} logged at this price` : ''}${tail}`
      }
      case 'set_payments': {
        const target = refs[ch.subscription_id] ?? sub(ch.subscription_id)
        if (!isDay(ch.from) || !isDay(ch.to) || ch.from > ch.to) throw new Error('set_payments needs from and to (YYYY-MM-DD, from ≤ to)')
        const h = checkPayments(ch.payments, target.currency, main, { from: ch.from, to: ch.to })
        const before = refs[ch.subscription_id] ? [] : d.charges.filter((c) => c.subId === ch.subscription_id && c.date >= ch.from && c.date <= ch.to)
        return {
          label: `Set the **${target.name}** payments from ${dayText(ch.from)} to ${dayText(ch.to)}: ${before.length} logged now → ${h.lines.length} real one${h.lines.length === 1 ? '' : 's'} (${money(h.total, target.currency)})`,
          details: h.lines,
        }
      }
      case 'update_subscription': {
        const old = sub(ch.id)
        const input = { ...storeForm(old), ...toInput(ch) }
        if (ch.next_payment === undefined) input.anchor = nextCharge(old, t) ?? old.anchor
        const s = store.validateSub(input)
        const shown = { name: 'name', price: 'price', currency: 'currency', every: 'every', unit: 'unit', anchor: 'next payment', since: 'paying since', trial: 'free trial', category: 'category', payment: 'paid with', remindDays: 'reminder days', url: 'manage link', notes: 'notes' }
        const fmt = (k, v) => {
          if (k === 'price') return money(v, s.currency)
          if (k === 'anchor' || k === 'since') return v ? dayText(v) : '—'
          return v === null || v === '' || v === undefined ? '—' : String(v)
        }
        const diffs = Object.entries(shown)
          .filter(([k]) => k in toInput(ch) && String(old[k] ?? '') !== String(s[k] ?? '') && !(k === 'anchor' && (nextCharge(old, t) ?? old.anchor) === s.anchor))
          .map(([k, label]) => `${label} ${fmt(k, k === 'anchor' ? (nextCharge(old, t) ?? old.anchor) : old[k])} → ${fmt(k, s[k])}`)
        if (!diffs.length) throw new Error(`update_subscription for ${old.name} changes nothing`)
        return `Change **${old.name}**: ${diffs.join('; ')}`
      }
      case 'set_status': {
        const s = refs[ch.id] ?? sub(ch.id)
        if (!['pause', 'resume', 'cancel', 'reactivate'].includes(ch.action)) throw new Error('set_status needs action pause, resume, cancel or reactivate')
        if (ch.action === 'cancel') {
          const until = ch.until || (refs[ch.id] ? null : nextCharge(s, addDays(t, 1))) || (refs[ch.id] ? null : t)
          if (until && !isDay(until)) throw new Error('until must be YYYY-MM-DD')
          return `Mark **${s.name}** as cancelled: ${until ? `access until ${dayText(until)}, no payments from then` : 'no more payments from its next one'}`
        }
        return { pause: `Pause **${s.name}** (no payments or reminders)`, resume: `Resume **${s.name}**`, reactivate: `Make **${s.name}** active again` }[ch.action]
      }
      case 'delete_subscription': {
        const s = refs[ch.id] ?? sub(ch.id)
        const n = refs[ch.id] ? 0 : d.charges.filter((c) => c.subId === s.id).length
        return `Delete **${s.name}**${ch.remove_payments && n ? ` and its ${n} logged payment${n === 1 ? '' : 's'}` : ''}`
      }
      case 'add_payment': {
        const target = refs[ch.subscription_id] ?? sub(ch.subscription_id)
        const name = target.name
        const cur = target.currency
        if (!isDay(ch.date)) throw new Error('add_payment needs date YYYY-MM-DD')
        if (!(Number(ch.amount) >= 0)) throw new Error('add_payment needs amount')
        return `Add a payment for **${name}** on ${dayText(ch.date)}: ${cur ? money(Number(ch.amount), cur) : Number(ch.amount).toFixed(2)}${ch.note ? ` (${ch.note})` : ''}`
      }
      case 'update_payment': {
        const c = charge(ch.id)
        const parts = []
        if (ch.date !== undefined) {
          if (!isDay(ch.date)) throw new Error('date must be YYYY-MM-DD')
          parts.push(`date ${dayText(c.date)} → ${dayText(ch.date)}`)
        }
        if (ch.amount !== undefined) parts.push(`amount ${money(c.amount, c.currency)} → ${money(Number(ch.amount), c.currency)}`)
        if (ch.amount_main !== undefined && ch.amount_main !== null) parts.push(`charged ${money(Number(ch.amount_main), main)}`)
        if (ch.note !== undefined) parts.push(`note "${ch.note}"`)
        if (!parts.length) throw new Error('update_payment changes nothing')
        return `Change the **${c.name}** payment of ${dayText(c.date)}: ${parts.join('; ')}`
      }
      case 'remove_payment': {
        const c = charge(ch.id)
        return `Remove the **${c.name}** payment of ${dayText(c.date)} (${money(c.amount, c.currency)})`
      }
      case 'add_purchases': {
        if (!Array.isArray(ch.purchases) || !ch.purchases.length) throw new Error('add_purchases needs a non-empty purchases list')
        const lines = []
        let total = 0
        const problems = []
        const seen = new Set()
        ch.purchases.forEach((x, i) => {
          try {
            const pur = store.validatePurchase(purchaseInput(x, main))
            const key = `${pur.date}|${pur.amount}|${pur.currency}|${pur.name.toLowerCase()}`
            if (seen.has(key)) throw new Error('listed twice (add a note to tell real twins apart)')
            seen.add(key + (x.note ?? ''))
            const same = (d.purchases ?? []).find((y) => y.date === pur.date && y.amount === pur.amount && y.currency === pur.currency && y.name.toLowerCase() === pur.name.toLowerCase())
            if (same) throw new Error(`already in the app (id ${same.id})`)
            total += pur.main ?? 0
            lines.push(`${dayText(pur.date)} · ${pur.name}${pur.merchant ? ` (${pur.merchant})` : ''} · ${money(pur.amount, pur.currency)}${pur.currency !== main && pur.main !== null ? ` ≈ ${money(pur.main, main)}` : ''} · ${pur.category}`)
          } catch (err) {
            problems.push(`purchase ${i + 1} (${x?.date ?? '?'} ${x?.name ?? ''}): ${err.message}`)
          }
        })
        if (problems.length) throw new Error(problems.slice(0, 20).join('; ') + (problems.length > 20 ? ` (and ${problems.length - 20} more)` : ''))
        return { label: `Add **${lines.length} one-off purchase${lines.length === 1 ? '' : 's'}** to Purchases (≈ ${money(total, main)})`, details: lines }
      }
      case 'update_purchase': {
        const old = (d.purchases ?? []).find((x) => x.id === ch.id)
        if (!old) throw new Error(`no purchase has the id "${ch.id}"`)
        const input = { ...purchaseForm(old), ...purchaseInput(ch, null, true) }
        const pur = store.validatePurchase(input)
        const fields = { date: 'date', name: 'what', merchant: 'paid to', amount: 'amount', currency: 'currency', category: 'category', payment: 'paid with', note: 'note' }
        const diffs = Object.entries(fields).filter(([k]) => String(old[k] ?? '') !== String(pur[k] ?? '')).map(([k, l]) => `${l} ${k === 'amount' ? money(old.amount, old.currency) : old[k] || '—'} → ${k === 'amount' ? money(pur.amount, pur.currency) : pur[k] || '—'}`)
        if (ch.amount_main !== undefined && ch.amount_main !== null) diffs.push(`charged ${money(Number(ch.amount_main), main)}`)
        if (!diffs.length) throw new Error('update_purchase changes nothing')
        return `Change the purchase **${old.name}** (${dayText(old.date)}): ${diffs.join('; ')}`
      }
      case 'remove_purchase': {
        const old = (d.purchases ?? []).find((x) => x.id === ch.id)
        if (!old) throw new Error(`no purchase has the id "${ch.id}"`)
        return `Remove the purchase **${old.name}** of ${dayText(old.date)} (${money(old.amount, old.currency)})`
      }
      case 'add_reminder':
      case 'update_reminder': {
        const old = ch.op === 'update_reminder' ? (d.reminders ?? []).find((r) => r.id === ch.id) : null
        if (ch.op === 'update_reminder' && !old) throw new Error(`no reminder has the id "${ch.id}"`)
        if (ch.subscription_id && !d.subs.some((x) => x.id === ch.subscription_id) && !refs[ch.subscription_id]) throw new Error(`no subscription has the id "${ch.subscription_id}"`)
        const input = reminderInput(ch, old)
        const r = store.validateReminder(input)
        if (ch.op === 'add_reminder' && r.due < nowLocal() && r.repeat === 'none') throw new Error(`due ${r.due.replace('T', ' ')} is already past (it would nag at once); check the date`)
        const what = `${r.heavy ? `heavy, every ${r.every} min until done` : 'one notification'}${r.repeat !== 'none' ? `, ${REPEATS[r.repeat]}` : ''}`
        const when = `${dayText(r.due.slice(0, 10))} at ${r.due.slice(11)}`
        if (old) return `Change the reminder **${old.title}**: ${r.title !== old.title ? `"${r.title}", ` : ''}${when} (${what})`
        return `Remind: **${r.title}** · ${when} (${what})${r.note ? ` · ${r.note}` : ''}`
      }
      case 'remove_reminder': {
        const old = (d.reminders ?? []).find((r) => r.id === ch.id)
        if (!old) throw new Error(`no reminder has the id "${ch.id}"`)
        return `Remove the reminder **${old.title}**`
      }
      case 'update_settings': {
        const parts = []
        if (ch.budget !== undefined) parts.push(ch.budget === null ? 'no monthly budget' : `monthly budget ${money(Number(ch.budget), ch.main_currency ?? main)}`)
        if (ch.main_currency !== undefined) parts.push(`main currency ${ch.main_currency}`)
        if (ch.remind_days !== undefined) parts.push(`reminders ${ch.remind_days} days before`)
        if (ch.remind_days_long !== undefined) parts.push(`${ch.remind_days_long} days before yearly payments`)
        if (!parts.length) throw new Error('update_settings changes nothing')
        return `Settings: ${parts.join('; ')}`
      }
      default:
        throw new Error(`unknown op "${ch.op}": use one of ${OPS.join(', ')}`)
    }
  }

  /** A tool's purchase fields → the store's (partial: only what was given, for updates). */
  function purchaseInput(x, main, partial = false) {
    const map = { date: 'date', name: 'name', merchant: 'merchant', amount: 'amount', currency: 'currency', amount_main: 'amountMain', category: 'category', paid_with: 'payment', note: 'note' }
    const out = partial ? {} : { currency: main }
    for (const [k, v] of Object.entries(map)) if (x?.[k] !== undefined) out[v] = x[k]
    if (typeof out.currency === 'string') out.currency = out.currency.toUpperCase()
    return out
  }
  const purchaseForm = (x) => ({ id: x.id, date: x.date, name: x.name, merchant: x.merchant, amount: x.amount, currency: x.currency, amountMain: x.mainGiven ? x.main : undefined, category: x.category, payment: x.payment, note: x.note })

  /** A tool's reminder fields → the store's (for updates, the old ones fill the gaps). */
  function reminderInput(a, old) {
    const due = a.due !== undefined ? toDateTime(a.due) ?? a.due : old?.due
    return {
      ...(old ? { id: old.id } : {}),
      title: a.title ?? old?.title,
      note: a.note ?? old?.note ?? '',
      due,
      every: a.every_minutes ?? old?.every ?? 5,
      heavy: a.heavy ?? old?.heavy ?? true,
      repeat: a.repeat ?? old?.repeat ?? 'none',
      subId: a.subscription_id !== undefined ? a.subscription_id : old?.subId,
    }
  }

  const statementPayment = (p) => ({ date: p.date, amount: p.amount, amountMain: p.amount_main, note: p.note })

  const publicProposal = ({ undo, ...p }) => ({ ...p, canUndo: p.state === 'applied' && !!undo })

/** Forgiving spellings: a single add_purchase (or add_payments, etc.) becomes the op the app knows. */
  function normalize(ch) {
    if (!ch || typeof ch !== 'object') return ch
    if (ch.op === 'add_purchase') {
      const { op, purchases, ...one } = ch
      return { op: 'add_purchases', purchases: Array.isArray(purchases) ? purchases : [one] }
    }
    const aliases = { add_subscriptions: 'add_subscription', update_purchases: 'update_purchase', remove_purchases: 'remove_purchase', delete_purchase: 'remove_purchase', delete_payment: 'remove_payment', cancel_subscription: 'set_status' }
    if (aliases[ch.op]) return { ...ch, op: aliases[ch.op], ...(ch.op === 'cancel_subscription' ? { action: 'cancel' } : {}) }
    return ch
  }

  function propose(chatId, { summary, changes }) {
    if (!Array.isArray(changes) || !changes.length) throw new Error('changes must be a non-empty list')
    changes = changes.map(normalize)
    const refs = {}
    const errors = []
    const items = changes.map((ch, i) => {
      try {
        return { op: ch.op, args: ch, ...describe(ch, refs) }
      } catch (err) {
        errors.push(`change ${i + 1} (${ch.op}): ${err.message}`)
        return null
      }
    })
    if (errors.length) return { text: `Not proposed: fix these and call propose_changes again.\n${errors.join('\n')}`, isError: true }
    const p = { id: nextId(), chatId: Number(chatId) || null, summary: String(summary ?? '').slice(0, 300), changes: items, state: 'pending', created: now(), results: null }
    db.proposals.push(p)
    save()
    const run = running.get(p.chatId)
    if (run) run.proposals.push(p.id)
    emit({ type: 'proposal', chatId: p.chatId, proposal: publicProposal(p) })
    return { text: `Proposal #${p.id} with ${items.length} change(s) is waiting for the user's approval in the app. Nothing has changed yet.\n${items.map((x, i) => `${i + 1}. ${x.label.replaceAll('**', '')}`).join('\n')}` }
  }

  function applyProposal(id, indexes) {
    const p = db.proposals.find((x) => x.id === Number(id))
    if (!p) throw new Error('That proposal no longer exists.')
    if (p.state !== 'pending') throw new Error(`That proposal was already ${p.state}.`)
    const chosen = (Array.isArray(indexes) ? indexes : p.changes.map((_, i) => i)).filter((i) => p.changes[i]).sort((a, b) => a - b)
    if (!chosen.length) throw new Error('Pick at least one change.')
    const d = store.get()
    // What the changes touch, so Undo can put it back.
    const touched = new Set()
    const touchedPurchases = new Set()
    const touchedReminders = new Set()
    for (const i of chosen) {
      const a = p.changes[i].args
      if (a.op === 'update_purchase' || a.op === 'remove_purchase') touchedPurchases.add(a.id)
      if (a.op === 'update_reminder' || a.op === 'remove_reminder') touchedReminders.add(a.id)
      if (['update_subscription', 'set_status', 'delete_subscription'].includes(a.op) && d.subs.some((s) => s.id === a.id)) touched.add(a.id)
      if ((a.op === 'add_payment' || a.op === 'set_payments') && d.subs.some((s) => s.id === a.subscription_id)) touched.add(a.subscription_id)
      if (a.op === 'update_payment' || a.op === 'remove_payment') {
        const c = d.charges.find((x) => x.id === a.id)
        if (c) touched.add(c.subId)
      }
    }
    const snap = store.snapshot([...touched], [...touchedPurchases], [...touchedReminders])
    const createdReminders = []
    const created = []
    const createdPurchases = []
    const refs = {}
    const results = {}
    for (const i of chosen) {
      const a = p.changes[i].args
      try {
        if (a.op === 'add_subscription') {
          const real = Array.isArray(a.payments) && a.payments.length
          const newId = store.saveSub(addInput(a, store.get().settings.mainCurrency), { backfill: !real })
          created.push(newId)
          if (a.ref) refs[a.ref] = newId
          if (real) {
            const dates = a.payments.map((p) => p.date).sort()
            store.setPayments(newId, dates[0], dates.at(-1), a.payments.map(statementPayment))
          }
        } else if (a.op === 'set_payments') {
          store.setPayments(refs[a.subscription_id] ?? a.subscription_id, a.from, a.to, a.payments.map(statementPayment))
        } else if (a.op === 'update_subscription') {
          const old = store.get().subs.find((s) => s.id === a.id)
          if (!old) throw new Error('That subscription no longer exists.')
          const input = { ...storeForm(old), ...toInput(a) }
          if (a.next_payment === undefined) input.anchor = nextCharge(old, todayStr()) ?? old.anchor
          store.saveSub(input)
        } else if (a.op === 'set_status') store.setStatus(refs[a.id] ?? a.id, a.action, a.until)
        else if (a.op === 'delete_subscription') store.deleteSub(refs[a.id] ?? a.id, { keepCharges: !a.remove_payments })
        else if (a.op === 'add_purchases') {
          const main = store.get().settings.mainCurrency
          for (const x of a.purchases) createdPurchases.push(store.savePurchase(purchaseInput(x, main), { source: 'assistant', write: false }))
          store.save()
        } else if (a.op === 'update_purchase') {
          const old = store.get().purchases.find((x) => x.id === a.id)
          if (!old) throw new Error('That purchase no longer exists.')
          store.savePurchase({ ...purchaseForm(old), ...purchaseInput(a, null, true) })
        } else if (a.op === 'remove_purchase') store.deletePurchase(a.id)
        else if (a.op === 'add_reminder') createdReminders.push(store.saveReminder({ ...reminderInput(a), subId: refs[a.subscription_id] ?? a.subscription_id ?? null }, { source: 'assistant' }))
        else if (a.op === 'update_reminder') {
          const old = store.get().reminders.find((r) => r.id === a.id)
          if (!old) throw new Error('That reminder no longer exists.')
          store.saveReminder(reminderInput(a, old))
        } else if (a.op === 'remove_reminder') store.deleteReminder(a.id)
        else if (a.op === 'add_payment') store.addCharge(refs[a.subscription_id] ?? a.subscription_id, { date: a.date, amount: a.amount, amountMain: a.amount_main, note: a.note })
        else if (a.op === 'update_payment') store.updateCharge(a.id, { ...(a.date !== undefined ? { date: a.date } : {}), ...(a.amount !== undefined ? { amount: a.amount } : {}), ...(a.amount_main !== undefined ? { main: a.amount_main ?? '' } : {}), ...(a.note !== undefined ? { note: a.note } : {}) })
        else if (a.op === 'remove_payment') store.deleteCharge(a.id)
        else if (a.op === 'update_settings')
          store.saveSettings({ ...(a.budget !== undefined ? { budget: a.budget ?? '' } : {}), ...(a.main_currency ? { mainCurrency: String(a.main_currency).toUpperCase() } : {}), ...(a.remind_days !== undefined ? { remindDays: a.remind_days } : {}), ...(a.remind_days_long !== undefined ? { remindDaysLong: a.remind_days_long } : {}) })
        results[i] = 'applied'
      } catch (err) {
        results[i] = `failed: ${err.message}`
      }
    }
    p.state = 'applied'
    p.decided = now()
    p.results = results
    p.undo = { snap, created, createdPurchases, createdReminders }
    save()
    return publicProposal(p)
  }

  function discardProposal(id) {
    const p = db.proposals.find((x) => x.id === Number(id))
    if (!p) throw new Error('That proposal no longer exists.')
    if (p.state !== 'pending') throw new Error(`That proposal was already ${p.state}.`)
    p.state = 'discarded'
    p.decided = now()
    save()
    return publicProposal(p)
  }

  function undoProposal(id) {
    const p = db.proposals.find((x) => x.id === Number(id))
    if (!p || p.state !== 'applied' || !p.undo) throw new Error('That proposal cannot be undone.')
    store.restore(p.undo.snap, p.undo.created, p.undo.createdPurchases ?? [], p.undo.createdReminders ?? [])
    p.state = 'undone'
    p.undo = null
    save()
    return publicProposal(p)
  }

  function callTool(name, args, chatId) {
    try {
      if (name === 'get_overview') return { text: JSON.stringify(overview(), null, 1) }
      if (name === 'list_subscriptions') return { text: JSON.stringify(subscriptionsList(args?.include_ended !== false), null, 1) }
      if (name === 'list_reminders') return { text: JSON.stringify(remindersList(), null, 1) }
      if (name === 'list_purchases') return { text: JSON.stringify(purchasesList(args), null, 1) }
      if (name === 'list_payments') return { text: JSON.stringify(paymentsList(args), null, 1) }
      if (name === 'propose_changes') return propose(chatId, args ?? {})
      return { text: `Unknown tool ${name}`, isError: true }
    } catch (err) {
      return { text: `Failed: ${err.message}`, isError: true }
    }
  }

  // ---------- replies ----------

  /** The earlier conversation as text, to start a fresh Claude Code session that still knows what was said. */
  function transcript(messages) {
    const lines = messages
      .filter((m) => !m.error && (m.content || m.images.length))
      .map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.images.length ? `[sent ${m.images.length} picture(s), no longer visible] ` : ''}${m.files?.length ? `[attached ${m.files.map((f) => f.name).join(', ')}, no longer included] ` : ''}${m.content}`)
    return lines.length ? `(Our conversation so far, for context:)\n\n${lines.join('\n\n')}\n\n(The user's new message:)\n\n` : ''
  }

  /** Adds the user's message and starts the reply; what happens is emitted as { type: 'text' | 'tool' | 'proposal' | 'done' | 'error', chatId }. */
  function send(chatId, content, images = [], files = []) {
    const chat = findChat(chatId)
    if (!chat) throw new Error('That chat no longer exists.')
    if (running.has(chat.id)) throw new Error('The assistant is still answering in this chat.')
    content = String(content ?? '').trim()
    const pictures = saveImages(images)
    const attached = saveFiles(files)
    if (!content && !pictures.length && !attached.length) throw new Error('Write something (or add a picture or a file).')
    if (!content) content = attached.length ? `(${attached.map((f) => f.name).join(', ')})` : pictures.length === 1 ? '(a picture)' : `(${pictures.length} pictures)`
    const earlier = db.messages.filter((m) => m.chatId === chat.id)
    const userMessage = addMessage(chat.id, 'user', content, { images: pictures.map((p) => p.file), files: attached.map(({ file, name, lines }) => ({ file, name, lines })) })
    // What the assistant reads: the message, then each file in full.
    const prompt = content + attached.map((f) => `\n\n[Attached file "${f.name}" (${f.lines} lines):]\n\`\`\`\n${f.text}\n\`\`\``).join('')
    if (chat.title === 'New chat') {
      const t = content.replace(/\s+/g, ' ').slice(0, 50)
      chat.title = t.length < content.length ? `${t}…` : t
      save()
    }
    const run = { controller: new AbortController(), proposals: [], text: '', tools: [] }
    running.set(chat.id, run)
    emit({ type: 'user', chatId: chat.id, message: userMessage })

    const onEvent = (ev) => {
      if (ev.type === 'text') run.text += ev.text
      if (ev.type === 'tool') run.tools.push({ name: ev.name, input: ev.input, at: ev.at })
      emit({ ...ev, chatId: chat.id })
    }
    const model = currentModel(store)
    const attempt = (sessionId, resume, prompt) =>
      runReply({ system: systemPrompt(), prompt, sessionId, resume, api: apiBase(), chatId: chat.id, model, images: pictures.map(({ mediaType, data }) => ({ mediaType, data })), onEvent, signal: run.controller.signal })
    // On a Venice model the app sends the conversation itself each time (Venice keeps nothing between requests).
    const history = () =>
      earlier
        .filter((m) => !m.error && m.content)
        .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: `${m.images?.length ? `[sent ${m.images.length} picture(s), no longer visible] ` : ''}${m.files?.length ? `[attached ${m.files.map((f) => f.name).join(', ')}, no longer included] ` : ''}${m.content}` }))

    ;(async () => {
      try {
        let result
        if (!isClaudeModel(model)) {
          result = await venice({
            key: store.secret('veniceKey'),
            model,
            system: systemPrompt(),
            history: history(),
            prompt,
            images: pictures.map(({ mediaType, data }) => ({ mediaType, data })),
            tools: TOOLS,
            callTool: async (name, args) => callTool(name, args, chat.id),
            onEvent,
            signal: run.controller.signal,
          })
          result.sessionId = null // the next Claude reply starts afresh, from the whole conversation
        } else if (chat.sessionId) {
          try {
            result = await attempt(chat.sessionId, true, prompt)
          } catch (err) {
            if (err.kind !== 'no_session') throw err
            run.text = ''
            result = await attempt(randomUUID(), false, transcript(earlier) + prompt)
          }
        } else result = await attempt(randomUUID(), false, transcript(earlier) + prompt)
        chat.sessionId = result.sessionId
        const message = addMessage(chat.id, 'assistant', result.text, { tools: result.tools.map(({ name, at }) => ({ name, at })), proposals: run.proposals, model, ...(result.cost ? { cost: result.cost } : {}) })
        running.delete(chat.id)
        emit({ type: 'done', chatId: chat.id, message })
      } catch (err) {
        const message = addMessage(chat.id, 'assistant', run.text.trim(), { tools: run.tools.map(({ name, at }) => ({ name, at })), proposals: run.proposals, error: err.message, model })
        running.delete(chat.id)
        emit({ type: 'error', chatId: chat.id, message })
      }
    })()
    return userMessage
  }

  const stop = (chatId) => running.get(Number(chatId))?.controller.abort()
  /** The reply being written in a chat right now (for a page opened in the middle of it). */
  const live = (chatId) => {
    const r = running.get(Number(chatId))
    return r ? { text: r.text, tools: r.tools.map(({ name, at }) => ({ name, at })), proposals: r.proposals } : null
  }

  return {
    tools: () => TOOLS,
    callTool,
    listChats,
    newChat,
    getChat: (id) => ({ ...getChat(id), live: live(id) }),
    renameChat,
    deleteChat,
    send,
    stop,
    applyProposal,
    discardProposal,
    undoProposal,
    imagePath,
    busy: () => running.size,
  }
}
