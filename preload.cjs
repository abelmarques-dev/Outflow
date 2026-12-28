// The window's only door to the app: a fixed set of calls, no Node access. The phone makes the same calls over HTTP (ui/api.js).
const { contextBridge, ipcRenderer } = require('electron')

const call = async (channel, ...args) => {
  const r = await ipcRenderer.invoke(channel, ...args)
  if (!r.ok) throw new Error(r.error)
  return r.value
}

contextBridge.exposeInMainWorld('subs', {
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
  nagFit: (height) => call('nag:fit', height),
  nagHide: () => call('nag:hide'),
  nagOpen: () => call('nag:open'),
  deletePurchase: (id) => call('purchase:delete', id),
  exportPurchasesCsv: () => call('data:purchasesCsv'),
  saveSettings: (s) => call('settings:set', s),
  refreshRates: () => call('rates:refresh'),
  aiModels: () => call('ai:models'),
  setVeniceKey: (key) => call('ai:key', key),
  openUrl: (url) => call('open:url', url),
  openDataFolder: () => call('open:data'),
  exportJson: () => call('data:export'),
  exportCsv: () => call('data:csv'),
  importJson: () => call('data:import'),
  remoteStatus: () => call('remote:status'),
  setPhonePassword: (password) => call('remote:password', password),
  forgetDevice: (id) => call('remote:forget', id),
  tailscaleServe: () => call('remote:serve'),
  setAutostart: (on) => call('remote:autostart', on),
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
  on: (channel, fn) => {
    if (!['data:changed', 'open:sub', 'ui:add', 'chat:event', 'ui:go'].includes(channel)) return
    ipcRenderer.on(channel, (_e, payload) => fn(payload))
  },
})
