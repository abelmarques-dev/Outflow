// npm test: the date arithmetic, schedules, reminders and the store (in a temporary folder). Free and offline.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addMonths, chargesBetween, convert, dueReminders, isCounted, leadDays, nextCharge, perMonth, stateOf, upcomingBetween } from '../lib/core.mjs'
import { createStore } from '../lib/store.mjs'

const sub = (o = {}) => ({ id: 's1', name: 'Test', price: 10, currency: 'EUR', unit: 'month', every: 1, anchor: '2026-01-31', since: '2026-01-31', status: 'active', ...o })

test('months clamp to the last day and come back to the 31st', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28')
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29')
  assert.equal(addMonths('2026-01-31', 2), '2026-03-31')
  assert.equal(addMonths('2026-03-31', -1), '2026-02-28')
  assert.equal(addMonths('2026-11-15', 2), '2027-01-15')
})

test('a monthly schedule from the 31st', () => {
  assert.deepEqual(chargesBetween(sub(), '2026-01-01', '2026-05-01'), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'])
})

test('schedules run backwards from the anchor down to "since"', () => {
  const s = sub({ anchor: '2026-12-03', since: '2026-09-03' })
  assert.deepEqual(chargesBetween(s, '2026-01-01', '2026-11-25'), ['2026-09-03', '2026-10-03', '2026-11-03'])
  assert.equal(nextCharge(s, '2026-11-25'), '2026-12-03')
  assert.equal(nextCharge(s, '2026-12-03'), '2026-12-03')
})

test('weekly, yearly and every-3-months schedules', () => {
  assert.deepEqual(chargesBetween(sub({ unit: 'week', anchor: '2026-11-02', since: '2026-11-02' }), '2026-11-01', '2026-11-30'), ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'])
  assert.equal(nextCharge(sub({ unit: 'year', anchor: '2024-02-29', since: '2024-02-29' }), '2026-11-25'), '2027-02-28')
  assert.deepEqual(chargesBetween(sub({ every: 3, anchor: '2026-01-15', since: '2026-01-15' }), '2026-01-01', '2026-12-31'), ['2026-01-15', '2026-04-15', '2026-07-15', '2026-10-15'])
})

test('cancelled: no charge on or after "until"; paused: nothing at all', () => {
  const c = sub({ anchor: '2026-11-10', since: '2026-01-10', status: 'cancelled', until: '2026-12-10' })
  assert.equal(nextCharge(c, '2026-11-25'), null)
  assert.equal(stateOf(c, '2026-11-25'), 'ending')
  assert.equal(stateOf(c, '2026-12-10'), 'ended')
  assert.equal(isCounted(c, '2026-11-25'), false)
  const p = sub({ status: 'paused' })
  assert.equal(nextCharge(p, '2026-11-25'), null)
  assert.deepEqual(upcomingBetween(p, '2026-11-01', '2027-11-01'), [])
})

test('trials', () => {
  const t = sub({ anchor: '2026-12-01', since: '2026-12-01', trial: true })
  assert.equal(stateOf(t, '2026-11-25'), 'trial')
  assert.equal(stateOf(t, '2026-12-01'), 'active')
  assert.deepEqual(chargesBetween(t, '2026-01-01', '2026-11-30'), [])
})

test('cost per month', () => {
  assert.equal(perMonth(sub({ price: 120, unit: 'year' })), 10)
  assert.equal(perMonth(sub({ price: 30, every: 3 })), 10)
  assert.ok(Math.abs(perMonth(sub({ price: 7, unit: 'week' })) - 30.436875) < 1e-9)
})

test('currency conversion through the EUR base', () => {
  const rates = { base: 'EUR', rates: { USD: 1.25, GBP: 0.8 } }
  assert.equal(convert(10, 'EUR', 'EUR', null), 10)
  assert.equal(convert(12.5, 'USD', 'EUR', rates), 10)
  assert.equal(convert(10, 'USD', 'GBP', rates), 6.4)
  assert.equal(convert(10, 'JPY', 'EUR', rates), null)
})

test('reminders: lead time, the day itself, once each, quiet hours', () => {
  const settings = { remindDays: 3, remindDaysLong: 7, remindOnDay: true, quietBefore: 8 }
  const s = sub({ anchor: '2026-11-28', since: '2026-01-28' })
  const at = (d, h = 10) => new Date(`${d}T${String(h).padStart(2, '0')}:00:00`)
  assert.equal(dueReminders({ subs: [s], settings, notified: {} }, at('2026-11-24')).length, 0)
  const r = dueReminders({ subs: [s], settings, notified: {} }, at('2026-11-25'))
  assert.equal(r.length, 1)
  assert.equal(r[0].days, 3)
  assert.equal(dueReminders({ subs: [s], settings, notified: { [r[0].key]: 1 } }, at('2026-11-26')).length, 0)
  assert.equal(dueReminders({ subs: [s], settings, notified: { [r[0].key]: 1 } }, at('2026-11-28', 7)).length, 0)
  assert.equal(dueReminders({ subs: [s], settings, notified: { [r[0].key]: 1 } }, at('2026-11-28')).length, 1)
  assert.equal(leadDays(sub({ unit: 'year' }), settings), 7)
  assert.equal(leadDays(sub({ unit: 'year', remindDays: 1 }), settings), 1)
})

test('store: back-filled history, catching up, price changes, cancel and pause', () => {
  const dir = mkdtempSync(join(tmpdir(), 'subs-test-'))
  try {
    const store = createStore(dir)
    const today = new Date()
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const next = iso(new Date(today.getFullYear(), today.getMonth() + 1, 5))
    const since = iso(new Date(today.getFullYear(), today.getMonth() - 3, 5))
    const id = store.saveSub({ name: 'Netflix', price: '13.99', currency: 'EUR', every: 1, unit: 'month', anchor: next, since, category: 'Streaming' })
    const paid = store.get().charges.filter((c) => c.subId === id)
    assert.equal(paid.length, today.getDate() >= 5 ? 4 : 3)
    assert.equal(paid[0].date, since)
    assert.equal(paid[0].main, 13.99)

    store.saveSub({ ...store.get().subs[0], price: 15.99 })
    assert.equal(store.get().subs[0].priceHistory[0].price, 13.99)
    assert.equal(store.get().charges.length, paid.length) // past payments keep their price

    // (The next payment is this month's 5th or next month's, depending on today.)
    const upcoming = nextCharge(store.get().subs[0], iso(today))
    store.setStatus(id, 'cancel', upcoming)
    assert.equal(nextCharge(store.get().subs[0], iso(today)), null)
    store.setStatus(id, 'reactivate')
    assert.equal(nextCharge(store.get().subs[0], iso(today)), upcoming)

    assert.throws(() => store.saveSub({ name: '', price: 1, currency: 'EUR', every: 1, unit: 'month', anchor: next }), /name/)
    assert.throws(() => store.saveSub({ name: 'x', price: 1, currency: 'EUR', every: 1, unit: 'month', anchor: 'soon' }), /next charge/)

    // Reopened from disk: the same data.
    assert.equal(createStore(dir).get().subs[0].price, 15.99)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assistant: proposals are checked, applied in part, and undone', async () => {
  const { createAssistant } = await import('../lib/assistant.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'subs-assist-'))
  try {
    const store = createStore(dir)
    const events = []
    const a = createAssistant({ store, dir, apiBase: () => 'http://127.0.0.1:1', emit: (e) => events.push(e) })
    const chat = a.newChat()
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const t = new Date()
    const next = iso(new Date(t.getFullYear(), t.getMonth() + 1, 3))
    const since = iso(new Date(t.getFullYear(), t.getMonth() - 2, 3))
    const netflix = store.saveSub({ name: 'Netflix', price: 13.99, currency: 'EUR', every: 1, unit: 'month', anchor: next, since })
    const before = store.get().charges.length

    // A bad change is refused with what is wrong.
    const bad = a.callTool('propose_changes', { summary: 'x', changes: [{ op: 'update_subscription', id: 'nope', price: 1 }] }, chat.id)
    assert.equal(bad.isError, true)
    assert.match(bad.text, /no subscription/)

    const ok = a.callTool(
      'propose_changes',
      {
        summary: 'Spotify, and Netflix went up',
        changes: [
          { op: 'add_subscription', ref: 'new1', name: 'Spotify', price: 11.99, next_payment: next, paid_with: 'PayPal' },
          { op: 'add_payment', subscription_id: 'new1', date: since, amount: 11.99, note: 'from the statement' },
          { op: 'update_subscription', id: netflix, price: 15.99 },
        ],
      },
      chat.id,
    )
    assert.ok(!ok.isError, ok.text)
    assert.match(ok.text, /waiting for the user/)
    const proposal = events.find((e) => e.type === 'proposal').proposal
    assert.equal(proposal.changes.length, 3)
    assert.match(proposal.changes[2].label, /price €13\.99 → €15\.99/)
    assert.equal(store.get().subs.length, 1) // nothing changed yet

    const applied = a.applyProposal(proposal.id, [0, 1, 2])
    assert.deepEqual(Object.values(applied.results), ['applied', 'applied', 'applied'])
    assert.equal(store.get().subs.length, 2)
    assert.equal(store.get().subs.find((s) => s.id === netflix).price, 15.99)
    assert.equal(store.get().charges.length, before + 1)
    assert.throws(() => a.applyProposal(proposal.id), /already applied/)

    a.undoProposal(proposal.id)
    assert.equal(store.get().subs.length, 1)
    assert.equal(store.get().subs[0].price, 13.99)
    assert.equal(store.get().charges.length, before)

    const tools = a.tools().map((x) => x.name)
    assert.deepEqual(tools, ['get_overview', 'list_subscriptions', 'list_payments', 'list_purchases', 'list_reminders', 'propose_changes'])
    assert.equal(JSON.parse(a.callTool('list_subscriptions', {}).text)[0].name, 'Netflix')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assistant: real payment history from a statement (add with payments, set_payments), and text files', async () => {
  const { createAssistant } = await import('../lib/assistant.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'subs-hist-'))
  try {
    const store = createStore(dir)
    const events = []
    const a = createAssistant({ store, dir, apiBase: () => 'http://127.0.0.1:1', emit: (e) => events.push(e) })
    const chat = a.newChat()
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const t = new Date()
    const day = (m) => iso(new Date(t.getFullYear(), t.getMonth() + m, 1))
    // Netflix is already there, with 3 automatic payments at €13.99.
    const netflix = store.saveSub({ name: 'Netflix', price: 13.99, currency: 'EUR', every: 1, unit: 'month', anchor: day(1), since: day(-2) })
    assert.equal(store.get().charges.length, 3)

    const r = a.callTool(
      'propose_changes',
      {
        summary: 'From the CSV',
        changes: [
          { op: 'add_subscription', name: 'Claude', price: 100, currency: 'USD', next_payment: day(1), payments: [{ date: day(-1), amount: 100, amount_main: 87.1 }, { date: day(0), amount: 100, amount_main: 86.2 }] },
          { op: 'set_payments', subscription_id: netflix, from: day(-2), to: day(0), payments: [{ date: day(-2), amount: 12.99 }, { date: day(-1), amount: 13.99 }, { date: day(0), amount: 13.99 }] },
        ],
      },
      chat.id,
    )
    assert.ok(!r.isError, r.text)
    const p = events.find((e) => e.type === 'proposal').proposal
    assert.equal(p.changes[0].details.length, 2)
    assert.match(p.changes[1].label, /3 logged now → 3 real ones/)

    // A payment in the future, or outside the period, is refused.
    const bad = a.callTool('propose_changes', { summary: 'x', changes: [{ op: 'set_payments', subscription_id: netflix, from: day(-2), to: day(-1), payments: [{ date: day(0), amount: 1 }] }] }, chat.id)
    assert.equal(bad.isError, true)

    a.applyProposal(p.id)
    const claude = store.get().subs.find((s) => s.name === 'Claude')
    const claudePays = store.get().charges.filter((c) => c.subId === claude.id)
    assert.equal(claudePays.length, 2) // only the real ones, no automatic history
    assert.equal(claudePays[0].main, 87.1)
    assert.equal(claude.since, day(-1))
    const nf = store.get().charges.filter((c) => c.subId === netflix)
    assert.deepEqual(nf.map((c) => c.amount), [12.99, 13.99, 13.99])
    a.undoProposal(p.id)
    assert.equal(store.get().subs.length, 1)
    assert.deepEqual(store.get().charges.map((c) => c.amount), [13.99, 13.99, 13.99])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('purchases: stored, proposed in bulk (duplicates refused), undone; a subscription can be added and ended in one proposal', async () => {
  const { createAssistant } = await import('../lib/assistant.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'subs-purch-'))
  try {
    const store = createStore(dir)
    store.setRates({ base: 'EUR', date: '2026-11-01', rates: { USD: 1.25 }, fetchedAt: Date.now() })
    const own = store.savePurchase({ date: '2026-01-02', name: 'Trading cards', merchant: 'A seller, via a bank transfer', amount: 529, currency: 'EUR', amountMain: 533.23, category: 'Collectibles' })
    assert.equal(store.get().purchases[0].id, own)
    assert.equal(store.get().purchases[0].main, 533.23)
    assert.throws(() => store.savePurchase({ date: 'soon', name: 'x', amount: 1, currency: 'EUR' }), /date/)

    const events = []
    const a = createAssistant({ store, dir, apiBase: () => 'http://127.0.0.1:1', emit: (e) => events.push(e) })
    const chat = a.newChat()
    const dup = a.callTool('propose_changes', { summary: 'x', changes: [{ op: 'add_purchases', purchases: [{ date: '2026-01-02', name: 'Trading cards', amount: 529, currency: 'EUR' }] }] }, chat.id)
    assert.equal(dup.isError, true)
    assert.match(dup.text, /already in the app/)

    const r = a.callTool(
      'propose_changes',
      {
        summary: 'One-offs, and a subscription that already ended',
        changes: [
          { op: 'add_purchases', purchases: [{ date: '2026-03-02', name: 'Steam game', amount: 19.99, category: 'Games' }, { date: '2026-04-10', name: 'Plush toy', amount: 50, currency: 'USD', category: 'Collectibles' }] },
          { op: 'update_purchase', id: own, category: 'Cards' },
          { op: 'add_subscription', ref: 'mj', name: 'Image Maker', price: 36.9, currency: 'USD', next_payment: '2026-11-17', payments: [{ date: '2026-10-17', amount: 36.9 }] },
          { op: 'set_status', id: 'mj', action: 'cancel', until: '2026-11-17' },
        ],
      },
      chat.id,
    )
    assert.ok(!r.isError, r.text)
    const p = events.find((e) => e.type === 'proposal').proposal
    assert.match(p.changes[0].label, /2 one-off purchases/)
    assert.match(p.changes[0].details[1], /US\$50\.00 ≈ €40\.00/)
    const applied = a.applyProposal(p.id)
    assert.deepEqual(Object.values(applied.results), ['applied', 'applied', 'applied', 'applied'])
    assert.equal(store.get().purchases.length, 3)
    assert.equal(store.get().purchases.find((x) => x.id === own).category, 'Cards')
    assert.equal(store.get().subs[0].status, 'cancelled')
    assert.equal(JSON.parse(a.callTool('list_purchases', { category: 'games' }).text).length, 1)

    a.undoProposal(p.id)
    assert.equal(store.get().purchases.length, 1)
    assert.equal(store.get().purchases[0].category, 'Collectibles')
    assert.equal(store.get().subs.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assistant: a single add_purchase is understood, and an unknown op lists the right ones', async () => {
  const { createAssistant } = await import('../lib/assistant.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'subs-alias-'))
  try {
    const store = createStore(dir)
    const events = []
    const a = createAssistant({ store, dir, apiBase: () => 'http://127.0.0.1:1', emit: (e) => events.push(e) })
    const chat = a.newChat()
    const r = a.callTool('propose_changes', { summary: 'x', changes: [{ op: 'add_purchase', date: '2026-01-02', name: 'Trading cards', amount: 529, currency: 'EUR', amount_main: 533.23 }] }, chat.id)
    assert.ok(!r.isError, r.text)
    const p = events.find((e) => e.type === 'proposal').proposal
    a.applyProposal(p.id)
    assert.equal(store.get().purchases[0].main, 533.23)
    const bad = a.callTool('propose_changes', { summary: 'x', changes: [{ op: 'buy_thing' }] }, chat.id)
    assert.match(bad.text, /use one of .*add_purchases/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reminders: due, snooze, done (repeating moves on), and set by the assistant with undo', async () => {
  const { nextRepeat, isActiveReminder, toDateTime, nowLocal } = await import('../lib/core.mjs')
  assert.equal(toDateTime('2026-12-24 18:30'), '2026-12-24T18:30')
  assert.equal(toDateTime('2026-12-24'), '2026-12-24T09:00')
  assert.equal(toDateTime('2026-12-24 25:00'), null)
  assert.equal(nextRepeat('2026-01-31T09:00', 'month', '2026-02-01T00:00'), '2026-02-28T09:00')
  assert.equal(nextRepeat('2026-12-01T09:00', 'week', '2026-12-20T10:00'), '2026-12-22T09:00')

  const { createAssistant } = await import('../lib/assistant.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'subs-rem-'))
  try {
    const store = createStore(dir)
    const past = '2020-01-01T09:00'
    const id = store.saveReminder({ title: 'Pay the rent', due: past, repeat: 'month' })
    const r = () => store.get().reminders.find((x) => x.id === id)
    assert.equal(r().heavy, true)
    assert.equal(r().every, 5)
    assert.ok(isActiveReminder(r(), nowLocal()))
    store.snoozeReminder(id, 10)
    assert.ok(!isActiveReminder(r(), nowLocal()))
    store.completeReminder(id)
    assert.ok(r().due > nowLocal()) // the next month after now
    assert.equal(r().done, false)
    const once = store.saveReminder({ title: 'Once', due: past, heavy: false })
    store.completeReminder(once)
    assert.equal(store.get().reminders.find((x) => x.id === once).done, true)
    assert.throws(() => store.saveReminder({ title: 'x', due: 'soon' }), /due/)

    const events = []
    const a = createAssistant({ store, dir, apiBase: () => 'http://127.0.0.1:1', emit: (e) => events.push(e) })
    const chat = a.newChat()
    const bad = a.callTool('propose_changes', { summary: 'x', changes: [{ op: 'add_reminder', title: 'Old', due: '2020-05-05 10:00' }] }, chat.id)
    assert.match(bad.text, /already past/)
    const ok = a.callTool('propose_changes', { summary: 'x', changes: [{ op: 'add_reminder', title: 'Cancel the trial', due: '2099-12-23 18:00', every_minutes: 10, note: 'Settings › Subscription' }, { op: 'update_reminder', id, every_minutes: 2 }] }, chat.id)
    assert.ok(!ok.isError, ok.text)
    const p = events.find((e) => e.type === 'proposal').proposal
    assert.match(p.changes[0].label, /heavy, every 10 min until done/)
    a.applyProposal(p.id)
    assert.equal(store.get().reminders.length, 3)
    assert.equal(r().every, 2)
    assert.equal(JSON.parse(a.callTool('list_reminders', {}).text).find((x) => x.title === 'Cancel the trial').state, 'scheduled')
    a.undoProposal(p.id)
    assert.equal(store.get().reminders.length, 2)
    assert.equal(r().every, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the old Subscriptions data folder is copied over once', async () => {
  const { bringOldData } = await import('../lib/migrate.mjs')
  const { mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs')
  const base = mkdtempSync(join(tmpdir(), 'subs-move-'))
  try {
    mkdirSync(join(base, 'Subscriptions', 'data'), { recursive: true })
    writeFileSync(join(base, 'Subscriptions', 'data', 'data.json'), '{"subs":[]}')
    const now = join(base, 'Outflow', 'data')
    assert.equal(bringOldData(now), true)
    assert.equal(readFileSync(join(now, 'data.json'), 'utf8'), '{"subs":[]}')
    assert.ok(existsSync(join(base, 'Subscriptions', 'data', 'MOVED.txt')))
    assert.equal(bringOldData(now), false) // only once
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
