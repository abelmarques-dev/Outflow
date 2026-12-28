// The Assistant page: chats with the model chosen in Settings › Assistant, which reads the app's data and proposes changes. A proposal is a card under the reply;
// nothing changes until it is applied here (all of it or some), and it can be undone. Pictures and text files (CSV…) can go with a
// message: paste, drop, 📎, or the phone's camera.

import { esc, html, raw, toString } from './html.js'
import { markdown } from './markdown.js'
import { filesIn, isTextFile, readTextFile, toPicture } from './pictures.js'

const recall = (k) => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const remember = (k, v) => {
  try {
    localStorage.setItem(k, v)
  } catch {}
}

const C = { list: null, id: Number(recall('chatId')) || null, data: null, live: null, draft: '', pictures: [], files: [], busySending: false }
let ctx = null // { api, toast, confirmBox, openModal, closeModal, isPhone }

const TOOL_LABEL = { get_overview: 'Looked at the totals', list_subscriptions: 'Read the subscriptions', list_payments: 'Read the payments', propose_changes: 'Proposed changes' }
const STARTERS = [
  'Add Spotify: €11.99 a month, next payment on the 4th, paid with PayPal.',
  "Here's a screenshot of my bank statement: find my subscriptions and add them.",
  'Which subscriptions could I cancel to save the most?',
  'What will I pay in total next month?',
]

const $ = (sel, root = document) => root.querySelector(sel)
const imgUrl = (file) => `/api/images/${file}`
const timeFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

async function loadList() {
  C.list = await ctx.api.chats()
  if (C.id && !C.list.some((c) => c.id === C.id)) C.id = null
  if (!C.id && C.list.length) C.id = C.list[0].id
}

async function loadChat() {
  if (!C.id) {
    C.data = null
    C.live = null
    return
  }
  C.data = await ctx.api.chat(C.id)
  C.live = C.data.live
}

/** Called by app.js when the page is shown (or redrawn). */
export async function viewChat(el, context) {
  ctx = context
  el.classList.add('chat-mode')
  if (!C.list) {
    el.innerHTML = '<p class="muted" style="padding:24px">Loading…</p>'
    try {
      await loadList()
      await loadChat()
    } catch (err) {
      el.innerHTML = toString(html`<p class="error-line" style="padding:24px">${err.message}</p>`)
      return
    }
  }
  draw(el)
}

/** Chat events from the main process (the window) or the phone server: a reply being written, proposals, the end. */
export async function onChatEvent(ev) {
  const here = ev.chatId === C.id
  if (ev.type === 'text' && here) {
    C.live ??= { text: '', tools: [], proposals: [] }
    C.live.text += ev.text
    return drawLiveSoon()
  }
  if (ev.type === 'tool' && here) {
    C.live ??= { text: '', tools: [], proposals: [] }
    C.live.tools.push({ name: ev.name, at: ev.at })
    return drawLiveSoon()
  }
  // Anything else (a message added, a proposal, the reply finished): fetch afresh.
  if (!C.list) return
  try {
    await loadList()
    if (here) await loadChat()
  } catch {
    return
  }
  const el = document.getElementById('main')
  if (el?.classList.contains('chat-mode')) draw(el)
  if (here && ev.type === 'error' && ev.message?.error) ctx?.toast(ev.message.error, true)
}

let liveQueued = false
function drawLiveSoon() {
  if (liveQueued) return
  liveQueued = true
  requestAnimationFrame(() => {
    liveQueued = false
    const box = document.getElementById('liveReply')
    if (!box) {
      const el = document.getElementById('main')
      if (el?.classList.contains('chat-mode')) draw(el)
      return
    }
    const stick = nearBottom()
    box.innerHTML = toString(liveBody())
    if (stick) scrollToEnd()
  })
}

const msgsEl = () => document.getElementById('chatMsgs')
const nearBottom = () => {
  const m = msgsEl()
  return !m || m.scrollHeight - m.scrollTop - m.clientHeight < 120
}
const scrollToEnd = () => {
  const m = msgsEl()
  if (m) m.scrollTop = m.scrollHeight
}

// ---------- drawing ----------

function toolChips(tools) {
  const names = [...new Set((tools ?? []).map((t) => t.name))]
  if (!names.length) return ''
  return html`<div class="tool-chips">${names.map((n) => html`<span>${TOOL_LABEL[n] ?? n}</span>`)}</div>`
}

function proposalCard(p) {
  const pending = p.state === 'pending'
  const label = { pending: 'Waiting for you', applied: 'Applied', discarded: 'Discarded', undone: 'Undone' }[p.state]
  return html`<div class="proposal ${p.state}" data-proposal="${p.id}">
    <div class="p-head"><b>Proposed changes</b><span class="badge ${pending ? 'trial' : p.state === 'applied' ? 'active' : ''}">${label}</span></div>
    ${p.summary ? html`<div class="p-summary">${p.summary}</div>` : ''}
    ${pending && p.changes.length > 3 ? html`<div class="p-all"><button class="ghost small" data-p="all">Tick all</button><button class="ghost small" data-p="none">Untick all</button></div>` : ''}
    <ul class="p-list ${p.changes.length > 8 ? 'long' : ''}">
      ${p.changes.map((c, i) => {
        const result = p.results?.[i]
        return html`<li>
          ${pending ? html`<input type="checkbox" checked data-change="${i}" aria-label="Include this change" />` : html`<span class="p-mark ${result === 'applied' ? 'ok' : result ? 'bad' : ''}">${result === 'applied' ? '✓' : result ? '!' : '–'}</span>`}
          <span>${raw(markdown(c.label).replace(/^<p>|<\/p>$/g, ''))}${result && result !== 'applied' ? html`<span class="error-line"> ${result}</span>` : ''}
            ${c.details?.length ? html`<details class="p-details"><summary>${c.details.length} payment${c.details.length === 1 ? '' : 's'}</summary><ul>${c.details.map((d) => html`<li>${d}</li>`)}</ul></details>` : ''}</span>
        </li>`
      })}
    </ul>
    <div class="p-actions">
      ${pending ? html`<button class="primary" data-p="apply">Apply${p.changes.length > 1 ? html` <span data-count>(${p.changes.length})</span>` : ''}</button><button data-p="discard">Discard</button>` : ''}
      ${p.canUndo ? html`<button data-p="undo">Undo</button><span class="muted small">puts the affected subscriptions and their payments back as they were</span>` : ''}
    </div>
  </div>`
}

function liveBody() {
  const l = C.live
  return html`${toolChips(l.tools)}${l.text ? raw(markdown(l.text)) : ''}<div class="writing"><span class="dots"><i></i><i></i><i></i></span> ${l.text ? 'Writing…' : l.tools.length ? 'Looking at your data…' : 'Thinking…'}</div>
    ${(l.proposals ?? []).map((id) => C.data?.proposals.find((p) => p.id === id)).filter(Boolean).map(proposalCard)}`
}

function messageHtml(m) {
  const props = (m.proposals ?? []).map((id) => C.data.proposals.find((p) => p.id === id)).filter(Boolean)
  if (m.role === 'user') {
    return html`<div class="msg user">
      ${m.images?.length ? html`<div class="sent-pictures">${m.images.map((f) => html`<button class="pic" data-pic="${f}" title="Show bigger"><img src="${imgUrl(f)}" alt="" /></button>`)}</div>` : ''}
      ${m.files?.length ? html`<div class="sent-files">${m.files.map((f) => html`<span class="file-chip" title="${f.name}">📄 ${f.name} <span class="muted">· ${f.lines} lines</span></span>`)}</div>` : ''}
      <div class="bubble">${m.content}</div>
      <div class="msg-time">${timeFmt.format(new Date(m.at))}</div>
    </div>`
  }
  return html`<div class="msg assistant">
    ${toolChips(m.tools)}
    <div class="md">${raw(markdown(m.content))}</div>
    ${m.error ? html`<div class="error-line">⚠ ${m.error}</div>` : ''}
    ${props.map(proposalCard)}
    ${m.model ? html`<div class="msg-time">${modelName(m.model)}${m.cost ? ` · about $${m.cost < 0.01 ? m.cost.toFixed(4) : m.cost.toFixed(2)}` : ''}</div>` : ''}
  </div>`
}

const CLAUDE_NAMES = { 'claude-sonnet-5-6': 'Claude Sonnet 5.6', 'claude-opus-5-6': 'Claude Opus 5.6', 'claude-haiku-5-5': 'Claude Haiku 5.5', 'claude-opus-5-5': 'Claude Opus 5.5' }
const modelName = (id) => CLAUDE_NAMES[id] ?? `${id} (Venice)`

function draw(el) {
  const keepFocus = document.activeElement?.id === 'chatInput'
  // Redrawing replaces the message list, which would start again at the top: keep the reader where they were (at the end when
  // they were following along, or another chat was opened; else at the same place).
  const before = msgsEl()
  const sameChat = !!before && C.drawnChat === C.id
  const stick = !sameChat || nearBottom()
  const keepTop = before?.scrollTop ?? 0
  const list = C.list ?? []
  const cur = list.find((c) => c.id === C.id)
  const running = !!cur?.running || !!C.live
  el.innerHTML = toString(html`<div class="chat-layout">
    <aside class="chat-list">
      <button class="primary" data-chat="new">+ New chat</button>
      <div class="chat-items">
        ${list.map((c) => html`<div class="chat-item ${c.id === C.id ? 'active' : ''}" data-chat-open="${c.id}">
          <span class="t">${c.running ? html`<span class="run-dot" title="Writing a reply"></span>` : ''}${c.title}</span>
          <button class="ghost small x" data-chat-del="${c.id}" title="Delete this chat" aria-label="Delete this chat">×</button>
        </div>`)}
      </div>
      <p class="muted small chat-note">It reads your data and proposes changes; nothing changes until you apply them. The model is chosen in Settings › Assistant.</p>
    </aside>
    <section class="chat-main">
      <header class="chat-head">
        <select id="chatPick" aria-label="Chat">${list.length ? list.map((c) => html`<option value="${c.id}" ${c.id === C.id ? raw('selected') : ''}>${c.title}</option>`) : html`<option>New chat</option>`}</select>
        <h2>${cur?.title ?? 'Assistant'}</h2>
        <span class="spacer"></span>
        ${cur ? html`<button class="ghost small desk-only" data-chat="rename">Rename</button>` : ''}
        <button class="small phone-only" data-chat="new">+ New</button>
      </header>
      <div class="chat-msgs" id="chatMsgs">
        ${!C.data || !C.data.messages.length
          ? html`<div class="chat-empty">
              <h3>What should I do?</h3>
              <p class="muted">Tell me about a subscription, send a screenshot of a bank statement or a receipt, or ask about your spending. I propose the changes; you apply them.</p>
              <div class="starters">${STARTERS.map((s) => html`<button data-starter="${s}">${s}</button>`)}</div>
            </div>`
          : C.data.messages.map(messageHtml)}
        ${C.live ? html`<div class="msg assistant" id="liveReply">${liveBody()}</div>` : ''}
        ${running && !C.live ? html`<div class="msg assistant"><div class="writing"><span class="dots"><i></i><i></i><i></i></span> Writing a reply…</div></div>` : ''}
      </div>
      ${C.pictures.length || C.files.length
        ? html`<div class="picture-tray">${C.pictures.map((p, i) => html`<span class="picture-thumb" title="${p.name}"><img src="${p.preview}" alt="" /><button type="button" data-unpic="${i}" title="Remove" aria-label="Remove picture">×</button></span>`)}
            ${C.files.map((f, i) => html`<span class="file-chip" title="${f.name}">📄 ${f.name} <span class="muted">· ${f.lines} lines</span><button type="button" class="ghost small" data-unfile="${i}" title="Remove" aria-label="Remove file">×</button></span>`)}
            <span class="muted small">${attachText()} will go with your message</span></div>`
        : ''}
      <form class="composer" id="composer">
        <button type="button" class="attach" data-chat="attach" title="Add pictures or a CSV / text file (or paste with Ctrl+V, or drop them here)" aria-label="Add pictures or files">📎</button>
        <input type="file" id="picPicker" accept="image/*,.csv,.tsv,.txt,.json,text/csv,text/plain,text/tab-separated-values" multiple hidden />
        <textarea id="chatInput" rows="1" placeholder="Ask, or give me a task…">${C.draft}</textarea>
        ${running ? html`<button type="button" data-chat="stop">Stop</button>` : html`<button class="primary" type="submit" ${C.busySending ? raw('disabled') : ''}>Send</button>`}
      </form>
    </section>
  </div>`)
  wire(el)
  const input = $('#chatInput', el)
  grow(input)
  if (keepFocus || (!ctx.isPhone() && !C.data?.messages.length)) {
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }
  C.drawnChat = C.id
  if (stick) {
    scrollToEnd()
    // Pictures load after the list is drawn and push the end further down: follow them, unless the reader scrolls away first.
    let follow = true
    const list = msgsEl()
    for (const ev of ['wheel', 'touchstart', 'keydown']) list.addEventListener(ev, () => (follow = false), { once: true, passive: true })
    for (const img of list.querySelectorAll('img')) if (!img.complete) img.addEventListener('load', () => follow && scrollToEnd(), { once: true })
  } else msgsEl().scrollTop = keepTop
}

const grow = (t) => {
  t.style.height = 'auto'
  t.style.height = `${Math.min(200, t.scrollHeight + 2)}px`
}

// ---------- actions ----------

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`
const attachText = () => [C.pictures.length ? plural(C.pictures.length, 'picture') : '', C.files.length ? plural(C.files.length, 'file') : ''].filter(Boolean).join(' and ')

/** Pictures and text files (CSV, TSV, TXT) picked, pasted or dropped. */
async function addFiles(files) {
  try {
    const texts = files.filter(isTextFile)
    const pics = files.filter((f) => !isTextFile(f))
    const madePics = await Promise.all(pics.map((f) => toPicture(f, f.name || 'screenshot')))
    const madeTexts = await Promise.all(texts.map(readTextFile))
    C.pictures = [...C.pictures, ...madePics]
    C.files = [...C.files, ...madeTexts]
    if (C.pictures.length > 10 || C.files.length > 10) {
      C.pictures = C.pictures.slice(0, 10)
      C.files = C.files.slice(0, 10)
      ctx.toast('At most 10 pictures and 10 files per message.', true)
    }
  } catch (err) {
    ctx.toast(err.message, true)
  }
  draw(document.getElementById('main'))
}

async function send() {
  const text = C.draft.trim()
  if ((!text && !C.pictures.length && !C.files.length) || C.busySending) return
  C.busySending = true
  const pictures = C.pictures
  const files = C.files
  try {
    if (!C.id) {
      const c = await ctx.api.newChat()
      C.id = c.id
      remember('chatId', C.id)
    }
    C.draft = ''
    C.pictures = []
    C.files = []
    C.live = { text: '', tools: [], proposals: [] }
    draw(document.getElementById('main'))
    await ctx.api.sendChat(C.id, text, pictures.map(({ type, data }) => ({ type, data })), files.map(({ name, text: t }) => ({ name, text: t })))
    await loadList()
    await loadChat()
    // Still being written (the usual case): keep showing it as live until the 'done' event.
    if (C.list.find((c) => c.id === C.id)?.running) C.live ??= { text: '', tools: [], proposals: [] }
  } catch (err) {
    // Not sent: give the text, pictures and files back.
    C.draft = text
    C.pictures = pictures
    C.files = files
    C.live = null
    ctx.toast(err.message, true)
  } finally {
    C.busySending = false
    const el = document.getElementById('main')
    if (el?.classList.contains('chat-mode')) draw(el)
  }
}

function showPicture(file) {
  const m = ctx.openModal(html`<div class="body" style="padding:8px"><img class="big-pic" src="${imgUrl(file)}" alt="" /></div><footer><span class="spacer"></span><button data-close>Close</button></footer>`)
  $('[data-close]', m).onclick = ctx.closeModal
}

async function proposalAction(card, what) {
  const id = Number(card.dataset.proposal)
  if (what === 'all' || what === 'none') {
    card.querySelectorAll('[data-change]').forEach((c) => (c.checked = what === 'all'))
    const count = card.querySelector('[data-count]')
    if (count) count.textContent = `(${card.querySelectorAll('[data-change]:checked').length})`
    return
  }
  try {
    if (what === 'apply') {
      const picked = [...card.querySelectorAll('[data-change]')].filter((c) => c.checked).map((c) => Number(c.dataset.change))
      if (!picked.length) return ctx.toast('Tick at least one change.', true)
      const p = await ctx.api.applyProposal(id, picked)
      const failed = Object.values(p.results ?? {}).filter((r) => r !== 'applied').length
      ctx.toast(failed ? `${failed} change(s) could not be applied: see the card` : 'Applied', !!failed)
    } else if (what === 'discard') {
      await ctx.api.discardProposal(id)
    } else if (what === 'undo') {
      const ok = await ctx.confirmBox({ title: 'Undo these changes?', text: 'The subscriptions this proposal touched, and their payments, go back to how they were before it was applied (also undoing anything changed on them since).', ok: 'Undo' })
      if (!ok) return
      await ctx.api.undoProposal(id)
      ctx.toast('Undone')
    }
    await loadChat()
    ctx.reload() // the totals, lists and calendar change too
  } catch (err) {
    ctx.toast(err.message, true)
  }
}

function wire(el) {
  const input = $('#chatInput', el)
  input.addEventListener('input', () => {
    C.draft = input.value
    grow(input)
  })
  input.addEventListener('keydown', (e) => {
    // Enter sends on the computer; on a phone it makes a new line (the Send button sends).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !ctx.isPhone()) {
      e.preventDefault()
      send()
    }
  })
  input.addEventListener('paste', (e) => {
    const files = filesIn(e.clipboardData?.items)
    if (files.length) {
      e.preventDefault()
      addFiles(files)
    }
  })
  $('#composer', el).addEventListener('submit', (e) => {
    e.preventDefault()
    send()
  })
  const main = $('.chat-main', el)
  main.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.items ?? [])].some((i) => i.kind === 'file')) {
      e.preventDefault()
      main.classList.add('dragging')
    }
  })
  main.addEventListener('dragleave', (e) => !main.contains(e.relatedTarget) && main.classList.remove('dragging'))
  main.addEventListener('drop', (e) => {
    const files = filesIn(e.dataTransfer?.items)
    main.classList.remove('dragging')
    if (!files.length) return
    e.preventDefault()
    addFiles(files)
  })
  const picker = $('#picPicker', el)
  picker.addEventListener('change', () => {
    addFiles([...(picker.files ?? [])])
    picker.value = ''
  })
  $('#chatPick', el).addEventListener('change', (e) => openChat(Number(e.target.value)))

  el.querySelector('.chat-layout').addEventListener('click', async (e) => {
    const t = e.target
    const open = t.closest('[data-chat-open]')
    const del = t.closest('[data-chat-del]')
    if (del) {
      e.stopPropagation()
      const id = Number(del.dataset.chatDel)
      const c = C.list.find((x) => x.id === id)
      if (!(await ctx.confirmBox({ title: 'Delete this chat?', text: `"${c?.title}" and its messages. Changes you already applied stay.`, ok: 'Delete', danger: true }))) return
      try {
        await ctx.api.deleteChat(id)
        if (C.id === id) C.id = null
        await loadList()
        await loadChat()
      } catch (err) {
        ctx.toast(err.message, true)
      }
      return draw(document.getElementById('main'))
    }
    if (open) return openChat(Number(open.dataset.chatOpen))
    const starter = t.closest('[data-starter]')
    if (starter) {
      C.draft = starter.dataset.starter
      draw(document.getElementById('main'))
      return $('#chatInput').focus()
    }
    const pic = t.closest('[data-pic]')
    if (pic) return showPicture(pic.dataset.pic)
    const unfile = t.closest('[data-unfile]')
    if (unfile) {
      C.files.splice(Number(unfile.dataset.unfile), 1)
      return draw(document.getElementById('main'))
    }
    const unpic = t.closest('[data-unpic]')
    if (unpic) {
      C.pictures.splice(Number(unpic.dataset.unpic), 1)
      return draw(document.getElementById('main'))
    }
    const pa = t.closest('[data-p]')
    if (pa) return proposalAction(pa.closest('[data-proposal]'), pa.dataset.p)
    const tick = t.closest('[data-change]')
    if (tick) {
      const card = tick.closest('[data-proposal]')
      const n = card.querySelectorAll('[data-change]:checked').length
      const count = card.querySelector('[data-count]')
      if (count) count.textContent = `(${n})`
      return
    }
    const act = t.closest('[data-chat]')?.dataset.chat
    if (act === 'attach') return picker.click()
    if (act === 'stop') return ctx.api.stopChat(C.id).catch((err) => ctx.toast(err.message, true))
    if (act === 'new') {
      try {
        const c = await ctx.api.newChat()
        C.id = c.id
        remember('chatId', C.id)
        await loadList()
        await loadChat()
      } catch (err) {
        ctx.toast(err.message, true)
      }
      return draw(document.getElementById('main'))
    }
    if (act === 'rename') {
      const cur = C.list.find((c) => c.id === C.id)
      const m = ctx.openModal(
        html`<header><h2>Rename chat</h2></header><div class="body"><input id="chatTitle" style="width:100%" value="${cur?.title ?? ''}" /></div>
        <footer><span class="spacer"></span><button data-close>Cancel</button><button class="primary" data-save>Save</button></footer>`,
        { narrow: true },
      )
      $('[data-close]', m).onclick = ctx.closeModal
      $('[data-save]', m).onclick = async () => {
        try {
          await ctx.api.renameChat(C.id, $('#chatTitle', m).value)
          ctx.closeModal()
          await loadList()
          draw(document.getElementById('main'))
        } catch (err) {
          ctx.toast(err.message, true)
        }
      }
    }
  })
}

async function openChat(id) {
  C.id = id
  remember('chatId', id)
  try {
    await loadChat()
  } catch (err) {
    ctx.toast(err.message, true)
  }
  draw(document.getElementById('main'))
  scrollToEnd()
}
