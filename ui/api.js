// The page's way to the app. In the window it is window.subs (preload.cjs, over IPC). On the phone (or any browser) it is the same
// set of calls over HTTP (lib/remote.mjs), with a sign-in screen the first time a device comes through Tailscale.
import { html, toString } from './html.js'

export const isWeb = !window.subs

async function call(name, ...args) {
  let res
  try {
    res = await fetch(`/api/call/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subs': '1' }, body: JSON.stringify(args), credentials: 'same-origin' })
  } catch {
    throw new Error('The computer did not answer: is it on, with Outflow running and Tailscale connected?')
  }
  const body = await res.json().catch(() => ({}))
  if (res.status === 401 || body.kind === 'login') {
    location.reload() // back to the sign-in screen
    throw new Error(body.error ?? 'Sign in first.')
  }
  if (!res.ok || !body.ok) throw new Error(body.error ?? `The computer answered ${res.status}.`)
  return body.value
}

const onlyOnComputer = async () => {
  throw new Error('This can only be done on the computer.')
}

const listeners = { 'data:changed': [], 'chat:event': [] }
let events = null
function listen() {
  if (events) return
  events = new EventSource('/api/events')
  // 'changed' (reload the data) or a chat event as JSON (a reply being written…).
  events.onmessage = (e) => {
    if (e.data === 'changed') return listeners['data:changed'].forEach((fn) => fn())
    let ev
    try {
      ev = JSON.parse(e.data)
    } catch {
      return
    }
    listeners['chat:event'].forEach((fn) => fn(ev))
  }
  // When the phone wakes up or the connection drops, the browser reconnects by itself; catch up then too.
  events.onopen = () => listeners['data:changed'].forEach((fn) => fn())
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && listeners['data:changed'].forEach((fn) => fn()))

export const api =
  window.subs ??
  {
    state: () => call('state:get'),
    saveSub: (sub) => call('sub:save', sub),
    deleteSub: (id, opts) => call('sub:delete', id, opts),
    setStatus: (id, action, until) => call('sub:status', id, action, until),
    updateCharge: (id, fields) => call('charge:update', id, fields),
    deleteCharge: (id) => call('charge:delete', id),
    addCharge: (subId, charge) => call('charge:add', subId, charge),
    savePurchase: (x) => call('purchase:save', x),
    saveReminder: (r) => call('reminder:save', r),
    deleteReminder: (id) => call('reminder:delete', id),
    reminderDone: (id) => call('reminder:done', id),
    snoozeReminder: (id, minutes, until) => call('reminder:snooze', id, minutes, until),
    reopenReminder: (id) => call('reminder:reopen', id),
    nagFit: onlyOnComputer,
    nagHide: onlyOnComputer,
    nagOpen: onlyOnComputer,
    deletePurchase: (id) => call('purchase:delete', id),
    exportPurchasesCsv: async () => {
      location.href = '/api/purchases.csv'
      return true
    },
    saveSettings: (s) => call('settings:set', s),
    refreshRates: () => call('rates:refresh'),
    aiModels: () => call('ai:models'),
    setVeniceKey: onlyOnComputer,
    openUrl: async (url) => /^https?:\/\//i.test(url) && window.open(url, '_blank', 'noopener'),
    exportCsv: async () => {
      location.href = '/api/payments.csv'
      return true
    },
    openDataFolder: onlyOnComputer,
    exportJson: onlyOnComputer,
    importJson: onlyOnComputer,
    remoteStatus: onlyOnComputer,
    setPhonePassword: onlyOnComputer,
    forgetDevice: onlyOnComputer,
    tailscaleServe: onlyOnComputer,
    setAutostart: onlyOnComputer,
    chats: () => call('chat:list'),
    newChat: () => call('chat:new'),
    chat: (id) => call('chat:get', id),
    renameChat: (id, title) => call('chat:rename', id, title),
    deleteChat: (id) => call('chat:delete', id),
    sendChat: (id, text, images, files) => call('chat:send', id, text, images, files),
    stopChat: (id) => call('chat:stop', id),
    applyProposal: (id, indexes) => call('proposal:apply', id, indexes),
    discardProposal: (id) => call('proposal:discard', id),
    undoProposal: (id) => call('proposal:undo', id),
    signOut: async () => {
      await fetch('/api/remote/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {})
      location.reload()
    },
    on: (channel, fn) => {
      if (!listeners[channel]) return
      listeners[channel].push(fn)
      listen()
    },
  }

/** On the phone: waits until the device is signed in (showing the sign-in screen when it isn't). */
export async function ready() {
  if (!isWeb) return
  let status
  try {
    status = await fetch('/api/remote/status', { credentials: 'same-origin' }).then((r) => r.json())
  } catch {
    status = { signedIn: false, offline: true }
  }
  if (status.signedIn) return
  await new Promise((resolve) => signIn(status, resolve))
}

function signIn(status, done) {
  document.body.classList.add('login-mode')
  document.body.innerHTML = toString(html`<form class="login card" id="login">
    <img src="/build/icon.png" alt="" width="64" height="64" />
    <h1>Outflow</h1>
    ${status.offline
      ? html`<p class="muted">The computer did not answer. It needs to be on, with Outflow running (in the tray) and Tailscale connected on both devices.</p><button type="button" data-reload>Try again</button>`
      : !status.passwordSet
        ? html`<p class="muted">Phone access isn't set up yet. On the computer: Settings › Phone access › set a phone password. Then come back here.</p><button type="button" data-reload>Try again</button>`
        : html`<p class="muted">Enter the phone password you set on the computer. This device then stays signed in.</p>
          <input type="password" name="password" autocomplete="current-password" placeholder="Phone password" required autofocus />
          <button class="primary" type="submit">Sign in</button>
          <p class="error-line hidden" id="loginErr"></p>`}
  </form>`)
  const form = document.getElementById('login')
  form.querySelector('[data-reload]')?.addEventListener('click', () => location.reload())
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    const btn = form.querySelector('button[type=submit]')
    btn.disabled = true
    btn.textContent = 'Signing in…'
    const res = await fetch('/api/remote/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: form.password.value }), credentials: 'same-origin' }).catch(() => null)
    if (res?.ok) return location.reload()
    const err = document.getElementById('loginErr')
    err.textContent = (await res?.json().catch(() => null))?.error ?? 'The computer did not answer.'
    err.classList.remove('hidden')
    btn.disabled = false
    btn.textContent = 'Sign in'
  })
}
