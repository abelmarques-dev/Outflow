// Fills a data folder with made-up subscriptions, to look at the app without touching real data:
//   node scripts/demo.mjs <folder>   then   SUBS_DATA_DIR=<folder> npx electron .
import { addDays, addMonths, todayStr } from '../lib/core.mjs'
import { createStore } from '../lib/store.mjs'

const dir = process.argv[2]
if (!dir) {
  console.error('Usage: node scripts/demo.mjs <empty folder>')
  process.exit(1)
}
const store = createStore(dir)
if (store.get().subs.length) {
  console.error('That folder already has subscriptions in it; pick an empty one.')
  process.exit(1)
}
const t = todayStr()
store.setRates({ base: 'EUR', date: t, rates: { USD: 1.16, GBP: 0.84, BRL: 6.45 }, fetchedAt: Date.now(), source: 'demo rates' })
const add = (o) => store.saveSub({ every: 1, unit: 'month', currency: 'EUR', ...o })
add({ name: 'Netflix', price: 13.99, anchor: addDays(t, 2), since: addMonths(addDays(t, 2), -20), category: 'Streaming', payment: 'Visa …1234' })
add({ name: 'Spotify', price: 11.99, anchor: addDays(t, 9), since: addMonths(addDays(t, 9), -30), category: 'Music', payment: 'PayPal' })
add({ name: 'Claude', price: 100, currency: 'USD', anchor: addDays(t, 14), since: addMonths(addDays(t, 14), -8), category: 'AI', payment: 'Debit card' })
add({ name: 'Xbox Game Pass', price: 17.99, anchor: addDays(t, 0), since: addMonths(t, -14), category: 'Gaming', payment: 'Visa …1234' })
add({ name: 'Crunchyroll', price: 6.99, anchor: addDays(t, 21), category: 'Streaming', payment: 'Debit card', trial: true })
add({ name: 'iCloud+', price: 2.99, anchor: addDays(t, 17), since: addMonths(addDays(t, 17), -40), category: 'Cloud & storage', payment: 'Apple' })
add({ name: 'Nintendo Switch Online', price: 34.99, unit: 'year', anchor: addMonths(addDays(t, 40), 0), since: addMonths(addDays(t, 40), -36), category: 'Gaming', payment: 'Visa …1234' })
add({ name: 'Venice', price: 18, currency: 'USD', anchor: addDays(t, 5), since: addMonths(addDays(t, 5), -5), category: 'AI', payment: 'Debit card' })
add({ name: 'Gym', price: 29.9, anchor: addDays(t, 27), since: addMonths(addDays(t, 27), -11), category: 'Fitness & health', payment: 'Bank transfer' })
const yt = add({ name: 'YouTube Premium', price: 12.99, anchor: addDays(t, 11), since: addMonths(addDays(t, 11), -6), category: 'Streaming', payment: 'Visa …1234' })
store.setStatus(yt, 'cancel', addDays(t, 11))
store.saveSettings({ budget: 200 })
console.log(`Demo data in ${dir}: ${store.get().subs.length} subscriptions, ${store.get().charges.length} payments.`)
