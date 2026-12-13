// Safe HTML templates: everything interpolated is escaped unless it is itself a template (or raw()).
const RAW = Symbol('raw')

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
export const raw = (s) => ({ [RAW]: String(s) })

function show(v) {
  if (v === null || v === undefined || v === false) return ''
  if (Array.isArray(v)) return v.map(show).join('')
  if (typeof v === 'object' && RAW in v) return v[RAW]
  return esc(v)
}

export const html = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? show(vals[i]) : ''), ''))
export const toString = (t) => show(t)
