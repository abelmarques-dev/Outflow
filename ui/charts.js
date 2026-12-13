// The two charts, drawn by hand: spending per month (columns: paid, and still expected, stacked) and the monthly cost per
// category (horizontal bars). One hue for magnitude; "expected" is a darker step of it. Hover shows the exact numbers.
import { esc } from './html.js'

const tipEl = () => document.getElementById('tip')

export function showTip(evt, html) {
  const tip = tipEl()
  tip.innerHTML = html
  tip.classList.remove('hidden')
  const r = tip.getBoundingClientRect()
  let x = evt.clientX + 14
  let y = evt.clientY + 14
  if (x + r.width > window.innerWidth - 8) x = evt.clientX - r.width - 14
  if (y + r.height > window.innerHeight - 8) y = evt.clientY - r.height - 14
  tip.style.left = `${x}px`
  tip.style.top = `${y}px`
}
export const hideTip = () => tipEl().classList.add('hidden')

/** A round number at or above `max`, and the step between its 4–5 gridlines. */
function niceScale(max) {
  if (max <= 0) return { top: 10, step: 2.5 }
  const raw = max / 4
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= raw)
  return { top: Math.ceil(max / step) * step, step }
}

/** A bar's path: square at the baseline, 4px round corners at the data end (top). */
function colPath(x, y, w, h, r = 4) {
  if (h <= 0) return ''
  r = Math.min(r, h, w / 2)
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
}

/**
 * months: [{ key, label, year, paid, expected, current }]; fmt: (n) => string; fmtAxis: (n) => string.
 * Redraws itself when the card changes width.
 */
export function columnChart(el, months, { fmt, fmtAxis, single = null }) {
  const draw = () => {
    const W = Math.max(300, el.clientWidth)
    const H = 230
    const m = { l: 52, r: 6, t: 18, b: 28 }
    const pw = W - m.l - m.r
    const ph = H - m.t - m.b
    const { top, step } = niceScale(Math.max(...months.map((x) => x.paid + x.expected)))
    const y = (v) => m.t + ph - (v / top) * ph
    const band = pw / months.length
    const bw = Math.min(24, band * 0.62)
    // Month names need ~34px each: on a narrow screen only every 2nd or 3rd is written (counted back from the last).
    const labelStep = band >= 34 ? 1 : band >= 20 ? 2 : 3
    let s = `<svg width="${W}" height="${H}" role="img" aria-label="Spending per month">`
    for (let v = 0; v <= top + 1e-9; v += step) {
      s += `<line class="${v === 0 ? 'base-line' : 'grid-line'}" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>`
      s += `<text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end" class="num">${esc(fmtAxis(v))}</text>`
    }
    months.forEach((mo, i) => {
      const cx = m.l + band * i + band / 2
      const x = cx - bw / 2
      const hp = (mo.paid / top) * ph
      const he = (mo.expected / top) * ph
      const gap = hp > 0 && he > 0 ? 2 : 0
      s += `<g class="col" data-i="${i}">`
      s += `<rect class="hit" x="${m.l + band * i}" y="${m.t}" width="${band}" height="${ph}"/>`
      // Paid sits on the baseline (square there); expected rides on top with a 2px gap and carries the round end.
      if (hp > 0) s += he > 0 ? `<rect class="bar" x="${x}" y="${y(0) - hp}" width="${bw}" height="${hp}"/>` : `<path class="bar" d="${colPath(x, y(0) - hp, bw, hp)}"/>`
      if (he > 0) s += `<path class="bar soft" d="${colPath(x, y(0) - hp - gap - he, bw, he)}"/>`
      s += `</g>`
      if ((months.length - 1 - i) % labelStep === 0) {
        const label = mo.label + ((mo.label === 'Jan' || i === 0) && labelStep < 3 ? ` ’${String(mo.year).slice(2)}` : '')
        s += `<text x="${cx}" y="${H - 8}" text-anchor="middle" ${mo.current ? 'class="val"' : ''}>${esc(label)}</text>`
      }
      if (mo.current && mo.paid + mo.expected > 0) s += `<text class="val num" x="${cx}" y="${y(mo.paid + mo.expected) - 7 - gap}" text-anchor="middle">${esc(fmt(mo.paid + mo.expected))}</text>`
    })
    s += `</svg>`
    el.innerHTML = s
    el.querySelectorAll('.col').forEach((g) => {
      const mo = months[Number(g.dataset.i)]
      // single: one series (e.g. purchases), named by it; otherwise paid and still expected.
      const rows = single ? `<div class="row"><span>${esc(single)}</span><b class="num">${esc(fmt(mo.paid))}</b></div>` : [
        mo.paid > 0 || !mo.future ? `<div class="row"><span>Paid</span><b class="num">${esc(fmt(mo.paid))}</b></div>` : '',
        mo.expected > 0 || mo.future ? `<div class="row"><span>Expected</span><b class="num">${esc(fmt(mo.expected))}</b></div>` : '',
        mo.paid > 0 && mo.expected > 0 ? `<div class="row"><span>Total</span><b class="num">${esc(fmt(mo.paid + mo.expected))}</b></div>` : '',
      ].join('')
      g.addEventListener('mousemove', (e) => showTip(e, `<b>${esc(mo.long)}</b>${rows}`))
      g.addEventListener('mouseenter', () => g.classList.add('hover'))
      g.addEventListener('mouseleave', () => (g.classList.remove('hover'), hideTip()))
    })
  }
  draw()
  const ro = new ResizeObserver(() => draw())
  ro.observe(el)
  return () => ro.disconnect()
}

/** rows: [{ label, sub, value, tip }] sorted already; the bar length is value / max. */
export function barList(el, rows, { fmt }) {
  const max = Math.max(...rows.map((r) => r.value), 0) || 1
  el.innerHTML = `<div class="bars">${rows
    .map(
      (r, i) => `<div class="bar-row" data-i="${i}">
        <div class="bar-label"><span>${esc(r.label)}</span><small>${esc(r.sub)}</small></div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.max(0.5, (r.value / max) * 100)}%"></div></div>
        <div class="bar-val num">${esc(fmt(r.value))}</div>
      </div>`,
    )
    .join('')}</div>`
  el.querySelectorAll('.bar-row').forEach((row) => {
    const r = rows[Number(row.dataset.i)]
    row.addEventListener('mousemove', (e) => showTip(e, r.tip))
    row.addEventListener('mouseleave', hideTip)
  })
}

/**
 * Stacked columns for several series (e.g. subscriptions and purchases): cols [{ label, long, year, current, values: { key: n } }],
 * series [{ key, label, color }] bottom to top. 2px surface gaps between segments; the top one carries the round end.
 */
export function stackedColumns(el, cols, { series, fmt, fmtAxis }) {
  const draw = () => {
    const W = Math.max(300, el.clientWidth)
    const H = 240
    const m = { l: 52, r: 6, t: 20, b: 28 }
    const pw = W - m.l - m.r
    const ph = H - m.t - m.b
    const totals = cols.map((c) => series.reduce((n, s) => n + Math.max(0, c.values[s.key] ?? 0), 0))
    const { top, step } = niceScale(Math.max(...totals))
    const y = (v) => m.t + ph - (v / top) * ph
    const band = pw / cols.length
    const bw = Math.min(24, band * 0.62)
    const labelStep = band >= 34 ? 1 : band >= 20 ? 2 : 3
    const maxI = totals.indexOf(Math.max(...totals))
    let s = `<svg width="${W}" height="${H}" role="img" aria-label="${esc(series.map((x) => x.label).join(' and '))} per period">`
    for (let v = 0; v <= top + 1e-9; v += step) {
      s += `<line class="${v === 0 ? 'base-line' : 'grid-line'}" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>`
      s += `<text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end" class="num">${esc(fmtAxis(v))}</text>`
    }
    cols.forEach((c, i) => {
      const cx = m.l + band * i + band / 2
      const x = cx - bw / 2
      s += `<g class="col" data-i="${i}"><rect class="hit" x="${m.l + band * i}" y="${m.t}" width="${band}" height="${ph}"/>`
      const segs = series.map((se) => ({ se, h: (Math.max(0, c.values[se.key] ?? 0) / top) * ph })).filter((g) => g.h > 0)
      let base = y(0)
      segs.forEach((g, j) => {
        const last = j === segs.length - 1
        const h = Math.max(0, g.h - (j > 0 ? 2 : 0))
        const segTop = base - (j > 0 ? 2 : 0) - h
        s += last ? `<path d="${colPath(x, segTop, bw, h)}" style="fill:${g.se.color}"/>` : `<rect x="${x}" y="${segTop}" width="${bw}" height="${h}" style="fill:${g.se.color}"/>`
        base = segTop
      })
      s += `</g>`
      if ((cols.length - 1 - i) % labelStep === 0) s += `<text x="${cx}" y="${H - 8}" text-anchor="middle" ${c.current ? 'class="val"' : ''}>${esc(c.label)}</text>`
      if (i === maxI && totals[i] > 0) s += `<text class="val num" x="${cx}" y="${y(totals[i]) - 7}" text-anchor="middle">${esc(fmt(totals[i]))}</text>`
    })
    s += `</svg>`
    el.innerHTML = s
    el.querySelectorAll('.col').forEach((g) => {
      const i = Number(g.dataset.i)
      const c = cols[i]
      const rows = series.map((se) => `<div class="row"><span><i class="key" style="background:${se.color}"></i>${esc(se.label)}</span><b class="num">${esc(fmt(c.values[se.key] ?? 0))}</b></div>`).join('')
      g.addEventListener('mousemove', (e) => showTip(e, `<b>${esc(c.long)}</b>${rows}<div class="row"><span>Total</span><b class="num">${esc(fmt(totals[i]))}</b></div>`))
      g.addEventListener('mouseenter', () => g.classList.add('hover'))
      g.addEventListener('mouseleave', () => (g.classList.remove('hover'), hideTip()))
    })
  }
  draw()
  const ro = new ResizeObserver(() => draw())
  ro.observe(el)
  return () => ro.disconnect()
}
