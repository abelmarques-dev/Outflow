// The app's working parts without a window (lib/service.mjs), as the boot task runs them (background.mjs): it says who it is on the
// phone's port, serves the phone, makes way when the app itself starts, and never touches a reminder by itself. Over real HTTP on
// free ports; nothing is asked of the assistant's model or of the exchange-rate service.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addDays, todayStr } from '../lib/core.mjs'
import { askHandover, createService, sameFolder, whoRuns } from '../lib/service.mjs'
import { createStore } from '../lib/store.mjs'

const folders = []
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'subs-service-'))
  folders.push(dir)
  return dir
}
test.after(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// The exchange-rate service, here: never reached.
const offline = async () => {
  throw new Error('offline')
}
const until = async (fn) => {
  for (let i = 0; i < 200 && !fn(); i++) await wait(20)
}

test('the copy without a window says who it is, serves the phone, and hands over to the app', async () => {
  const dataDir = folder()
  let exited = 0
  const core = createService({ mode: 'background', dataDir, port: 0, rates: offline, exit: () => exited++ })
  assert.equal(await core.start(), true)
  const port = core.phoneAddress().port

  const there = await whoRuns(port)
  assert.deepEqual([there.app, there.mode, there.pid], ['outflow', 'background', process.pid])
  assert.ok(sameFolder(there.dataDir, dataDir.toUpperCase()))
  // Another device (through Tailscale) learns which app it is, not where its data is.
  const far = await (await fetch(`http://127.0.0.1:${port}/api/app/identity`, { headers: { 'x-forwarded-for': '100.64.0.9' } })).json()
  assert.deepEqual(far, { app: 'outflow', mode: 'background' })

  // Calls that need a screen have none here; the page and the phone's calls are served as usual.
  assert.throws(() => core.calls['open:data']({ remote: false }), /in the app on the computer/)
  assert.equal((await fetch(`http://127.0.0.1:${port}/ui/index.html`)).status, 200)
  const call = (name, ...args) => fetch(`http://127.0.0.1:${port}/api/call/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-subs': '1' }, body: JSON.stringify(args) }).then((r) => r.json())
  const saved = await call('sub:save', { name: 'Netflix', price: 12.99, currency: 'EUR', unit: 'month', every: 1, anchor: addDays(todayStr(), 10) })
  assert.equal(saved.ok, true)
  assert.equal((await call('state:get')).value.subs[0].name, 'Netflix')
  assert.equal((await call('chat:new')).value.title, 'New chat')

  // Only this computer's own app may ask it to make way: not another device, not a web page (which cannot add the header).
  const post = (headers) => fetch(`http://127.0.0.1:${port}/api/app/handover`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"now":true}' })
  assert.equal((await post({ 'x-subs': '1', 'x-forwarded-for': '100.64.0.9' })).status, 403)
  assert.equal((await post({})).status, 403)
  assert.equal(exited, 0)

  const r = await (await askHandover(port, false)).json()
  assert.deepEqual(r, { ok: true, waiting: false })
  await until(() => exited)
  assert.equal(exited, 1)
  assert.equal(await whoRuns(port), null) // the port is free for the app
  // What the phone saved is on disk for the app to load.
  assert.equal(createStore(dataDir).get().subs[0].name, 'Netflix')
})

test('the app itself does not make way', async () => {
  const desktop = createService({ mode: 'desktop', dataDir: folder(), port: 0, rates: offline })
  await desktop.start()
  const port = desktop.phoneAddress().port
  assert.equal((await askHandover(port, true)).status, 409)
  assert.equal((await whoRuns(port)).mode, 'desktop')
  await desktop.close()
})

test('a hand-over waits for the reply the assistant is writing; told to hurry, it stops it; no new reply starts meanwhile', async () => {
  // The stand-in model here: writes until it is stopped.
  let started = 0
  const claude = ({ signal }) => {
    started++
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Stopped.'), { kind: 'cancelled' }))))
  }
  let exited = false
  const bg = createService({ mode: 'background', dataDir: folder(), port: 0, rates: offline, run: claude, exit: () => (exited = true) })
  await bg.start()
  const chat = bg.calls['chat:new']({ remote: true })
  bg.calls['chat:send']({ remote: true }, chat.id, 'What do I pay a month?')
  await wait(30)
  assert.equal(started, 1)
  assert.equal(bg.busy(), true)

  assert.deepEqual(bg.handover(), { ok: true, waiting: true }) // the app started with Windows: no hurry
  const other = bg.calls['chat:new']({ remote: true })
  assert.throws(() => bg.calls['chat:send']({ remote: true }, other.id, 'Hello'), /starting on the computer/)
  await wait(400)
  assert.equal(exited, false)

  bg.handover({ now: true }) // the user opened the app
  await until(() => exited)
  assert.equal(exited, true)
  const msgs = bg.assistant.getChat(chat.id).messages
  assert.equal(msgs.at(-1).error, 'Stopped.') // the conversation keeps what happened
})

test('the copy without a window leaves every reminder as it was, for the app', async () => {
  const dataDir = folder()
  const today = todayStr()
  // A heavy reminder that is due, a light one, a repeating one, and a subscription charging today and one within its lead time:
  // the app would notify all of these.
  const seed = createStore(dataDir)
  seed.saveReminder({ title: 'Cancel the trial', due: '2020-01-01T09:00', heavy: true, every: 1 })
  seed.saveReminder({ title: 'Light one', due: '2020-01-01T09:00', heavy: false })
  seed.saveReminder({ title: 'Pay the rent', due: '2020-01-01T09:00', repeat: 'month' })
  seed.saveSub({ name: 'Spotify', price: 10.99, currency: 'EUR', unit: 'month', every: 1, anchor: today })
  seed.saveSub({ name: 'Claude', price: 18, currency: 'EUR', unit: 'month', every: 1, anchor: addDays(today, 2) })
  seed.saveSettings({ quietBefore: 0 }) // no quiet hours: the reminders are all due now
  const before = JSON.parse(readFileSync(seed.file, 'utf8'))

  // What the app would do (main.mjs gives these): here they must never be called.
  const used = []
  const bg = createService({ mode: 'background', dataDir, port: 0, rates: offline, remind: () => used.push('remind'), nag: () => used.push('nag'), exit: () => {} })
  await bg.start()
  bg.work() // the regular check runs at once
  // The phone looks, changes a setting and adds a reminder: in the app each of these checks the reminders again.
  bg.calls['state:get']({ remote: true })
  bg.calls['settings:set']({ remote: true }, { remindDays: 4 })
  bg.calls['reminder:save']({ remote: true }, { title: 'New from the phone', due: '2099-01-01T09:00' })
  await wait(700)
  bg.tick()
  assert.deepEqual(used, [])

  const after = JSON.parse(readFileSync(join(dataDir, 'data.json'), 'utf8'))
  assert.deepEqual(after.notified, before.notified) // no payment reminder marked as sent
  assert.deepEqual(after.notified, {})
  const old = after.reminders.filter((r) => r.title !== 'New from the phone')
  assert.deepEqual(old, before.reminders) // not sent, not snoozed, not done, not moved on
  for (const r of old) assert.deepEqual([r.lastNotified, r.snoozedUntil, r.done, r.due], [null, null, false, '2020-01-01T09:00'])

  bg.handover({ now: true })
  await wait(500)

  // The app, started afterwards with the same data, still has all of them to send.
  const sent = []
  const app = createService({ mode: 'desktop', dataDir, port: 0, rates: offline, remind: () => sent.push('remind'), nag: () => sent.push('nag') })
  app.tick()
  assert.deepEqual(sent, ['remind'])
  const { dueReminders, isActiveReminder, nowLocal } = await import('../lib/core.mjs')
  assert.equal(dueReminders(app.store.get()).length, 2)
  assert.equal(app.store.get().reminders.filter((r) => isActiveReminder(r, nowLocal())).length, 3)
  await app.close()
})
