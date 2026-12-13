// The Purchases tab: one-off purchases (not subscriptions), added by hand or by the Assistant (e.g. from a CSV of a year's
// spending). Totals per month and per category, a list by month, and a form to add or change one.
import { addMonths, chargeInMain, CURRENCIES, LOCALE, monthKey, money, todayStr } from '/lib/core.mjs'
import { barList, columnChart } from './charts.js'
import { esc as escTip, html, raw, toString } from './html.js'

export const PURCHASE_CATEGORIES = ['Games', 'Collectibles', 'Electronics', 'Clothing', 'Books & media', 'Food & delivery', 'Transport', 'Shopping', 'Gifts', 'Travel', 'Software & credits', 'Fees & taxes', 'Other']

const P = { year: String(new Date().getFullYear()), category: '', search: '' }
let ctx = null // { S, api, reload, toast, openModal, closeModal, confirmBox, render, dayLabel, monthName, compact }

const $ = (sel, root = document) => root.querySelector(sel)
const main = () => ctx.S.data.settings.mainCurrency
const m$ = (n, opts) => money(n, main(), opts)
const inMain = (x) => chargeInMain(x, main(), ctx.S.data.rates)
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`

export function viewPurchases(el, context) {
  ctx = context
  const all = ctx.S.data.purchases ?? []
  const years = [...new Set(all.map((x) => x.date.slice(0, 4)))].sort().reverse()
  if (P.year !== 'all' && !years.includes(P.year)) P.year = years[0] ?? 'all'
  const cats = [...new Set(all.map((x) => x.category))].sort((a, b) => a.localeCompare(b))
  const q = P.search.trim().toLowerCase()
  const list = all
    .filter((x) => (P.year === 'all' || x.date.startsWith(P.year)) && (!P.category || x.category === P.category) && (!q || `${x.name} ${x.merchant} ${x.note} ${x.payment}`.toLowerCase().includes(q)))
    .slice()
    .reverse()
  const total = list.reduce((n, x) => n + (inMain(x) ?? 0), 0)
  const missing = list.filter((x) => inMain(x) === null).length
  const groups = new Map()
  for (const x of list) (groups.get(monthKey(x.date)) ?? groups.set(monthKey(x.date), []).get(monthKey(x.date))).push(x)
  const biggest = list.reduce((b, x) => ((inMain(x) ?? 0) > (inMain(b ?? x) ?? 0) ? x : (b ?? x)), null)

  el.innerHTML = toString(html`
    <div class="page-head"><h1>Purchases</h1><span class="spacer"></span>
      <button class="primary" data-pur="add">+ Add a purchase</button><button data-pur="csv">Export CSV</button></div>
    ${all.length
      ? html`<div class="toolbar">
        <select id="purYear"><option value="all">All years</option>${years.map((y) => html`<option ${P.year === y ? raw('selected') : ''}>${y}</option>`)}</select>
        <select id="purCat"><option value="">Every category</option>${cats.map((c) => html`<option ${P.category === c ? raw('selected') : ''}>${c}</option>`)}</select>
        <input type="search" id="purSearch" placeholder="Search what, where, card…" value="${P.search}" />
        <span class="spacer"></span>
        <span>${plural(list.length, 'purchase')} · <b>${m$(total)}</b>${missing ? html` <span class="muted">(${missing} without a rate)</span>` : ''}</span>
      </div>
      ${list.length
        ? html`<div class="two">
          <div class="card"><h2>${P.year === 'all' ? 'Per month (last 12 months)' : `Per month in ${P.year}`}</h2><div id="purMonths" class="chart"></div></div>
          <div class="card"><h2>By category<span class="spacer"></span>${biggest ? html`<span class="muted small" style="font-weight:400">Biggest: ${biggest.name}, ${m$(inMain(biggest) ?? 0)}</span>` : ''}</h2><div id="purCats"></div></div>
        </div>`
        : ''}
      ${list.length ? '' : html`<div class="card muted">Nothing matches.</div>`}
      ${[...groups.entries()].map(([key, xs]) => html`<div class="month-block card">
        <h3>${ctx.monthName(key)}<span>${m$(xs.reduce((n, x) => n + (inMain(x) ?? 0), 0))}</span></h3>
        <table class="data"><tbody>${xs.map(
          (x) => html`<tr class="pur-row" data-purchase="${x.id}">
            <td class="pur-date">${ctx.dayLabel(x.date)}</td>
            <td><b class="pur-name">${x.name}</b>${x.merchant ? html` <span class="muted">· ${x.merchant}</span>` : ''}${x.note ? html`<div class="note">${x.note}</div>` : ''}</td>
            <td class="pur-cat"><span class="badge">${x.category}</span></td>
            <td class="pur-pay muted">${x.payment}</td>
            <td class="num">${money(x.amount, x.currency)}${x.currency !== main() ? html`<div class="muted small">≈ ${inMain(x) === null ? '?' : m$(inMain(x))}</div>` : ''}</td>
          </tr>`,
        )}</tbody></table>
      </div>`)}`
      : html`<div class="empty">
        <h2>One-off purchases</h2>
        <p>Everything you buy that isn't a subscription: games, cards, hardware, deliveries… Add them here, or give the Assistant a CSV or a screenshot of your purchases and it proposes them all at once.</p>
        <p><button class="primary" data-pur="add">+ Add a purchase</button> <button data-goto="chat">Open the Assistant</button></p>
      </div>`}`)

  if (all.length) {
    $('#purYear', el).addEventListener('change', (e) => ((P.year = e.target.value), ctx.render()))
    $('#purCat', el).addEventListener('change', (e) => ((P.category = e.target.value), ctx.render()))
    const search = $('#purSearch', el)
    search.addEventListener('input', () => {
      P.search = search.value
      const pos = search.selectionStart
      ctx.render()
      const again = $('#purSearch')
      again.focus()
      again.setSelectionRange(pos, pos)
    })
  }
  if (list.length) {
    drawMonths(list)
    drawCategories(list)
  }
  el.querySelectorAll('[data-pur]').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.dataset.pur === 'add') return openPurchaseForm()
      if (b.dataset.pur === 'csv') return ctx.attempt(async () => (await ctx.api.exportPurchasesCsv()) && ctx.toast('Purchases exported'))
    }),
  )
  el.querySelectorAll('[data-purchase]').forEach((row) => row.addEventListener('click', () => openPurchaseForm(all.find((x) => x.id === row.dataset.purchase))))
}

function drawMonths(list) {
  const t = todayStr()
  const first = P.year === 'all' ? addMonths(`${t.slice(0, 7)}-01`, -11) : `${P.year}-01-01`
  const months = []
  for (let i = 0; i < 12; i++) {
    const start = addMonths(first, i)
    const key = monthKey(start)
    const sum = list.filter((x) => x.date.startsWith(key)).reduce((n, x) => n + (inMain(x) ?? 0), 0)
    months.push({ key, label: ctx.monthName(key, 'short'), long: ctx.monthName(key), year: Number(key.slice(0, 4)), paid: Math.max(0, sum), expected: 0, current: key === t.slice(0, 7), future: start > t })
  }
  ctx.S.cleanup.push(columnChart($('#purMonths'), months, { fmt: (v) => m$(v), fmtAxis: (v) => `${money(0, main(), { whole: true }).replace(/[\d\s.,]/g, '')}${ctx.compact(v)}`, single: 'Spent' }))
}

function drawCategories(list) {
  const cats = new Map()
  for (const x of list) {
    const c = cats.get(x.category) ?? { value: 0, items: [] }
    c.value += inMain(x) ?? 0
    c.items.push(x)
    cats.set(x.category, c)
  }
  const rows = [...cats.entries()]
    .sort((a, b) => b[1].value - a[1].value)
    .map(([name, c]) => ({
      label: name,
      sub: plural(c.items.length, 'purchase'),
      value: Math.max(0, c.value),
      tip: `<b>${escTip(name)}</b>${c.items
        .slice()
        .sort((a, b) => (inMain(b) ?? 0) - (inMain(a) ?? 0))
        .slice(0, 6)
        .map((x) => `<div class="row"><span>${escTip(x.name)}</span><span class="num">${escTip(m$(inMain(x) ?? 0))}</span></div>`)
        .join('')}${c.items.length > 6 ? `<div class="row muted"><span>…and ${c.items.length - 6} more</span></div>` : ''}`,
    }))
  barList($('#purCats'), rows, { fmt: (v) => m$(v) })
}

/** Adds (no purchase) or changes a purchase. */
export function openPurchaseForm(x = null, context = ctx) {
  ctx = context
  const isNew = !x
  const v = x ?? { date: todayStr(), name: '', merchant: '', amount: '', currency: main(), category: '', payment: '', note: '' }
  const cats = [...new Set([...PURCHASE_CATEGORIES, ...(ctx.S.data.purchases ?? []).map((p) => p.category)])]
  const cards = [...new Set([...ctx.S.data.subs.map((s) => s.payment), ...(ctx.S.data.purchases ?? []).map((p) => p.payment)].filter(Boolean))]
  const m = ctx.openModal(html`
    <header><h2>${isNew ? 'Add a purchase' : v.name}</h2>${x?.source === 'assistant' ? html`<span class="badge">added by the Assistant</span>` : ''}</header>
    <div class="body"><form class="form" id="purForm" autocomplete="off">
      <label class="full">What<input name="name" value="${v.name}" placeholder="Trading cards, laptop charger…" /></label>
      <label>Date<input name="date" type="date" value="${v.date}" /></label>
      <label><span>Paid to <span class="faint">(optional)</span></span><input name="merchant" value="${v.merchant}" placeholder="Amazon, Steam…" /></label>
      <label><span>Amount <span class="faint">(negative for a refund)</span></span><div class="pair"><input name="amount" type="number" step="0.01" value="${v.amount}" placeholder="0.00" /><select name="currency">${[...new Set([v.currency, ...CURRENCIES])].map((c) => html`<option ${c === v.currency ? raw('selected') : ''}>${c}</option>`)}</select></div></label>
      <label id="purMainLabel"><span>Charged in ${main()} <span class="faint">(optional; empty = converted)</span></span><input name="amountMain" type="number" step="0.01" value="${x?.mainGiven ? x.main : ''}" /></label>
      <label>Category<input name="category" list="purCats" value="${v.category}" placeholder="Games, Collectibles…" /></label>
      <label>Paid with<input name="payment" list="purCards" value="${v.payment}" placeholder="Visa …1234, PayPal…" /></label>
      <label class="full">Note<input name="note" value="${v.note}" placeholder="optional" /></label>
      <div class="error-line hidden" id="purErr" style="grid-column:1/-1"></div>
    </form>
    <datalist id="purCats">${cats.map((c) => html`<option value="${c}"></option>`)}</datalist>
    <datalist id="purCards">${cards.map((c) => html`<option value="${c}"></option>`)}</datalist></div>
    <footer>${isNew ? '' : html`<button class="danger" data-act="delete">Delete</button>`}<span class="spacer"></span><button data-close>${isNew ? 'Cancel' : 'Close'}</button><button class="primary" data-save>${isNew ? 'Add' : 'Save'}</button></footer>`)
  const form = $('#purForm', m)
  const F = (n) => form.elements.namedItem(n)
  const showMain = () => $('#purMainLabel', m).classList.toggle('hidden', F('currency').value === main())
  F('currency').addEventListener('change', showMain)
  showMain()
  const save = async () => {
    const f = Object.fromEntries(new FormData(form).entries())
    if (F('currency').value === main()) f.amountMain = ''
    try {
      await ctx.api.savePurchase({ ...f, id: x?.id })
      ctx.closeModal()
      ctx.toast(isNew ? 'Purchase added' : 'Saved')
      ctx.reload()
    } catch (err) {
      const e = $('#purErr', m)
      e.textContent = err.message
      e.classList.remove('hidden')
    }
  }
  $('[data-save]', m).onclick = save
  form.addEventListener('submit', (e) => (e.preventDefault(), save()))
  $('[data-close]', m).onclick = ctx.closeModal
  $('[data-act=delete]', m)?.addEventListener('click', async () => {
    const ok = await ctx.confirmBox({ title: `Delete "${x.name}"?`, text: `${ctx.dayLabel(x.date)}: ${money(x.amount, x.currency)}.`, ok: 'Delete', no: 'Back', danger: true })
    if (!ok) return openPurchaseForm(x)
    if (await ctx.attempt(() => ctx.api.deletePurchase(x.id), 'Purchase deleted')) ctx.reload()
  })
}
