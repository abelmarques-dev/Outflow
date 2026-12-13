// The Spending tab: everything paid in a period, subscriptions and one-off purchases together. Totals and shares, both per month
// (stacked), by category, and the biggest items. Amounts in the main currency (what the bank charged when known, else converted).
import { addDays, addMonths, chargeInMain, monthKey, money, todayStr, upcomingBetween, convert } from '/lib/core.mjs'
import { barList, stackedColumns } from './charts.js'
import { esc, html, raw, toString } from './html.js'

const SUBS_COLOR = 'var(--series)'
const BUYS_COLOR = 'var(--series-2)'
const SP = { period: `year:${new Date().getFullYear()}`, view: 'chart' }
let ctx = null // { S, render, dayLabel, monthName, compact, openSub, openPurchase, remember }

const $ = (sel, root = document) => root.querySelector(sel)
const main = () => ctx.S.data.settings.mainCurrency
const m$ = (n, opts) => money(n, main(), opts)
const inMain = (x) => chargeInMain(x, main(), ctx.S.data.rates) ?? 0
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0)

/** The period's first and last day, and its columns (months, or years for a long "All time"). */
function periodOf(period, earliest) {
  const t = todayStr()
  const months = (from, n) => Array.from({ length: n }, (_, i) => addMonths(from, i))
  if (period.startsWith('year:')) {
    const y = period.slice(5)
    return { from: `${y}-01-01`, to: `${y}-12-31`, cols: months(`${y}-01-01`, 12).map((d) => ({ from: d, to: addDays(addMonths(d, 1), -1), kind: 'month' })), label: y }
  }
  if (period === 'last12') {
    const from = addMonths(`${t.slice(0, 7)}-01`, -11)
    return { from, to: t, cols: months(from, 12).map((d) => ({ from: d, to: addDays(addMonths(d, 1), -1), kind: 'month' })), label: 'the last 12 months' }
  }
  const from = `${(earliest ?? t).slice(0, 7)}-01`
  const n = (Number(t.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(t.slice(5, 7)) - Number(from.slice(5, 7)) + 1
  if (n <= 24) return { from, to: t, cols: months(from, n).map((d) => ({ from: d, to: addDays(addMonths(d, 1), -1), kind: 'month' })), label: 'all time' }
  const years = []
  for (let y = Number(from.slice(0, 4)); y <= Number(t.slice(0, 4)); y++) years.push({ from: `${y}-01-01`, to: `${y}-12-31`, kind: 'year' })
  return { from, to: t, cols: years, label: 'all time' }
}

export function viewSpending(el, context) {
  ctx = context
  const d = ctx.S.data
  const t = todayStr()
  const purchases = d.purchases ?? []
  const dates = [...d.charges.map((c) => c.date), ...purchases.map((x) => x.date)].filter((x) => x <= t).sort()
  const years = [...new Set([...dates.map((x) => x.slice(0, 4)), t.slice(0, 4)])].sort().reverse()
  if (SP.period.startsWith('year:') && !years.includes(SP.period.slice(5))) SP.period = `year:${t.slice(0, 4)}`
  const P = periodOf(SP.period, dates[0])
  const upto = P.to < t ? P.to : t
  const pays = d.charges.filter((c) => c.date >= P.from && c.date <= upto)
  const buys = purchases.filter((x) => x.date >= P.from && x.date <= upto)
  const subsTotal = pays.reduce((n, c) => n + inMain(c), 0)
  const buysTotal = buys.reduce((n, x) => n + inMain(x), 0)
  const total = subsTotal + buysTotal
  const subName = (c) => ctx.S.data.subs.find((s) => s.id === c.subId)?.name ?? c.name

  // Columns for the chart and table.
  const cols = P.cols.map((c) => {
    const inCol = (x) => x.date >= c.from && x.date <= c.to && x.date <= t
    const key = c.kind === 'month' ? monthKey(c.from) : c.from.slice(0, 4)
    return {
      key,
      label: c.kind === 'month' ? ctx.monthName(key, 'short') + (P.cols.length > 12 && key.endsWith('-01') ? ` ’${key.slice(2, 4)}` : '') : key,
      long: c.kind === 'month' ? ctx.monthName(key) : key,
      current: c.kind === 'month' ? key === t.slice(0, 7) : key === t.slice(0, 4),
      future: c.from > t,
      values: { subs: pays.filter(inCol).reduce((n, x) => n + inMain(x), 0), buys: buys.filter(inCol).reduce((n, x) => n + inMain(x), 0) },
    }
  })
  const elapsed = cols.filter((c) => !c.future).length || 1
  const biggest = cols.reduce((b, c) => (c.values.subs + c.values.buys > (b ? b.values.subs + b.values.buys : -1) ? c : b), null)

  // The rest of this year: subscription payments still to come (purchases can't be foreseen).
  let expectedRest = 0
  if (SP.period === `year:${t.slice(0, 4)}`) {
    for (const s of d.subs) for (const date of upcomingBetween(s, addDays(t, 1), `${t.slice(0, 4)}-12-31`)) expectedRest += convert(s.price, s.currency, main(), d.rates) ?? 0
  }

  // Categories across both kinds.
  const cats = new Map()
  const addCat = (name, kind, v) => {
    const c = cats.get(name) ?? { subs: 0, buys: 0 }
    c[kind] += v
    cats.set(name, c)
  }
  for (const c of pays) addCat(ctx.S.data.subs.find((s) => s.id === c.subId)?.category || 'Other', 'subs', inMain(c))
  for (const x of buys) addCat(x.category || 'Other', 'buys', inMain(x))

  // Biggest items: each subscription's payments together, each purchase on its own.
  const perSub = new Map()
  for (const c of pays) {
    const k = c.subId
    const e = perSub.get(k) ?? { kind: 'subs', id: k, name: subName(c), total: 0, n: 0 }
    e.total += inMain(c)
    e.n++
    perSub.set(k, e)
  }
  const top = [...perSub.values(), ...buys.map((x) => ({ kind: 'buys', id: x.id, name: x.name, total: inMain(x), date: x.date }))].sort((a, b) => b.total - a.total).slice(0, 10)

  const periodOptions = [...years.map((y) => [`year:${y}`, y]), ['last12', 'Last 12 months'], ['all', 'All time']]
  el.innerHTML = toString(html`
    <div class="page-head"><h1>Spending</h1><span class="muted">subscriptions and purchases together</span><span class="spacer"></span>
      <select id="spPeriod" aria-label="Period">${periodOptions.map(([v, l]) => html`<option value="${v}" ${SP.period === v ? raw('selected') : ''}>${l}</option>`)}</select></div>
    ${!pays.length && !buys.length
      ? html`<div class="card muted">Nothing paid in ${P.label} yet.</div>`
      : html`
    <div class="kpis">
      <div class="card hero">
        <div class="label">Spent in ${P.label}</div>
        <div class="value">${m$(total, { whole: total >= 10000 })}</div>
        <div class="share" role="img" aria-label="Subscriptions ${pct(subsTotal, total)}%, purchases ${pct(buysTotal, total)}%">
          ${subsTotal > 0 ? html`<div style="width:${pct(subsTotal, total)}%;background:${raw(SUBS_COLOR)}"></div>` : ''}${buysTotal > 0 ? html`<div style="flex:1;background:${raw(BUYS_COLOR)}"></div>` : ''}
        </div>
        <div class="legend"><span><i style="background:${raw(SUBS_COLOR)}"></i>Subscriptions ${pct(subsTotal, total)}%</span><span><i style="background:${raw(BUYS_COLOR)}"></i>Purchases ${pct(buysTotal, total)}%</span></div>
      </div>
      <div class="card tile"><div class="label">Subscriptions</div><div class="value">${m$(subsTotal)}</div><div class="sub">${plural(pays.length, 'payment')} · ${plural(perSub.size, 'subscription')}</div></div>
      <div class="card tile"><div class="label">Purchases</div><div class="value">${m$(buysTotal)}</div><div class="sub">${plural(buys.length, 'purchase')}</div></div>
      <div class="card tile"><div class="label">${expectedRest ? 'By the end of the year' : 'Per month on average'}</div>
        <div class="value">${expectedRest ? m$(total + expectedRest, { whole: true }) : m$(total / elapsed)}</div>
        <div class="sub">${expectedRest ? html`with ${m$(expectedRest)} of subscriptions still to come (purchases not included) · ${m$(total / elapsed)} a month so far` : biggest ? html`biggest: ${biggest.long}, ${m$(biggest.values.subs + biggest.values.buys)}` : ''}</div></div>
    </div>
    <div class="card" style="margin-bottom:16px">
      <h2>${P.cols[0]?.kind === 'year' ? 'Per year' : 'Per month'}
        <span class="legend" style="margin-left:14px"><span><i style="background:${raw(SUBS_COLOR)}"></i>Subscriptions</span><span><i style="background:${raw(BUYS_COLOR)}"></i>Purchases</span></span>
        <span class="spacer"></span>
        <span class="seg"><button data-sp="chart" class="${SP.view === 'chart' ? 'on' : ''}">Chart</button><button data-sp="table" class="${SP.view === 'table' ? 'on' : ''}">Table</button></span>
      </h2>
      <div id="spChart" class="chart"></div>
    </div>
    <div class="two">
      <div class="card"><h2>By category</h2><div id="spCats"></div></div>
      <div class="card"><h2>Biggest</h2>
        <table class="data top-table"><tbody>${top.map(
          (x) => html`<tr class="pay-row" data-sp-open="${x.kind}:${x.id}">
            <td><span class="kind-dot" style="background:${raw(x.kind === 'subs' ? SUBS_COLOR : BUYS_COLOR)}"></span>${x.name}</td>
            <td class="muted small">${x.kind === 'subs' ? plural(x.n, 'payment') : ctx.dayLabel(x.date)}</td>
            <td class="num">${m$(x.total)}</td>
          </tr>`,
        )}</tbody></table>
      </div>
    </div>`}`)

  $('#spPeriod', el).addEventListener('change', (e) => {
    SP.period = e.target.value
    ctx.render()
  })
  if (!pays.length && !buys.length) return
  el.querySelectorAll('[data-sp]').forEach((b) => b.addEventListener('click', () => ((SP.view = b.dataset.sp), ctx.render())))
  el.querySelectorAll('[data-sp-open]').forEach((row) =>
    row.addEventListener('click', () => {
      const [kind, id] = row.dataset.spOpen.split(':')
      if (kind === 'subs') ctx.openSub(id)
      else ctx.openPurchase(id)
    }),
  )

  const box = $('#spChart', el)
  if (SP.view === 'table') {
    box.innerHTML = toString(html`<table class="data"><thead><tr><th>${P.cols[0]?.kind === 'year' ? 'Year' : 'Month'}</th><th class="num">Subscriptions</th><th class="num">Purchases</th><th class="num">Total</th></tr></thead><tbody>
      ${cols.filter((c) => !c.future).map((c) => html`<tr><td>${c.long}</td><td class="num">${m$(c.values.subs)}</td><td class="num">${m$(c.values.buys)}</td><td class="num">${m$(c.values.subs + c.values.buys)}</td></tr>`)}
      <tr><td><b>Total</b></td><td class="num"><b>${m$(subsTotal)}</b></td><td class="num"><b>${m$(buysTotal)}</b></td><td class="num"><b>${m$(total)}</b></td></tr>
    </tbody></table>`)
  } else {
    ctx.S.cleanup.push(
      stackedColumns(box, cols, {
        series: [
          { key: 'subs', label: 'Subscriptions', color: SUBS_COLOR },
          { key: 'buys', label: 'Purchases', color: BUYS_COLOR },
        ],
        fmt: (v) => m$(v),
        fmtAxis: (v) => `${money(0, main(), { whole: true }).replace(/[\d\s.,]/g, '')}${ctx.compact(v)}`,
      }),
    )
  }

  const rows = [...cats.entries()]
    .map(([name, c]) => ({ name, ...c, value: c.subs + c.buys }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value)
    .map((r) => ({
      label: r.name,
      sub: [r.subs > 0 ? 'subscriptions' : '', r.buys > 0 ? 'purchases' : ''].filter(Boolean).join(' + '),
      value: r.value,
      tip: `<b>${esc(r.name)}</b>${r.subs > 0 ? `<div class="row"><span><i class="key" style="background:${SUBS_COLOR}"></i>Subscriptions</span><b class="num">${esc(m$(r.subs))}</b></div>` : ''}${r.buys > 0 ? `<div class="row"><span><i class="key" style="background:${BUYS_COLOR}"></i>Purchases</span><b class="num">${esc(m$(r.buys))}</b></div>` : ''}<div class="row muted"><span>${pct(r.value, total)}% of everything</span></div>`,
    }))
  barList($('#spCats', el), rows, { fmt: (v) => m$(v) })
}
