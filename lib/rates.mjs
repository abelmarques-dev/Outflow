// Exchange rates: the European Central Bank's daily reference rates, through Frankfurter (free, no key, nothing about you is sent).
// Fetched at most every 12 hours; when offline the last ones are kept.
const URL = 'https://api.frankfurter.dev/v1/latest?base=EUR'
const MAX_AGE = 12 * 3600 * 1000

export const ratesStale = (rates) => !rates?.fetchedAt || Date.now() - rates.fetchedAt > MAX_AGE

export async function fetchRates() {
  const res = await fetch(URL, { signal: AbortSignal.timeout(15000), headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`The exchange-rate service answered ${res.status}.`)
  const d = await res.json()
  if (d?.base !== 'EUR' || typeof d.rates !== 'object') throw new Error('The exchange-rate service sent something unexpected.')
  return { base: 'EUR', date: d.date, rates: d.rates, fetchedAt: Date.now(), source: 'European Central Bank (via frankfurter.dev)' }
}
