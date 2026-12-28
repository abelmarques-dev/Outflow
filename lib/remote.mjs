// Phone access: the app also answers over HTTP on 127.0.0.1:<PORT>, and
// `tailscale serve --https=10000` passes https://<computer>.<tailnet>.ts.net:10000/ on to it, so only the user's own devices on their
// tailnet can reach it. The phone gets the same page as the window.
// Requests that come through Tailscale are "remote": they need the phone password once, then a year-long cookie keeps the phone
// signed in. Requests from the computer itself are never asked for anything. Some calls only make sense on the computer.
import { execFile } from 'node:child_process'
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { imageType } from './assistant.mjs'
import { createServer } from 'node:http'
import { join } from 'node:path'

export const HTTPS_PORT = 10000
const COOKIE = 'subs_session'
const YEAR = 365 * 24 * 3600

// Calls the phone may not make: native dialogs and folders on the computer, and phone access itself (and its boot task).
const LOCAL_ONLY = new Set(['ai:key', 'nag:fit', 'nag:hide', 'nag:open', 'open:url', 'open:data', 'data:export', 'data:import', 'data:csv', 'data:purchasesCsv', 'remote:status', 'remote:password', 'remote:forget', 'remote:serve', 'remote:autostart'])

/** Tailscale's proxy marks what it passes on, and this server only listens on 127.0.0.1. */
export function isRemote(req) {
  const h = req.headers
  if (h['tailscale-user-login'] || h['x-forwarded-for'] || h['x-forwarded-proto']) return true
  return !/^(127\.|::1$|::ffff:127\.)/.test(req.socket?.remoteAddress ?? '')
}

const sha = (s) => createHash('sha256').update(s).digest('hex')

function cookieOf(header = '') {
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === COOKIE) return decodeURIComponent(v.join('='))
  }
  return null
}

/** A short name for the device, from its browser's description. */
function deviceName(ua = '') {
  const android = ua.match(/Android [\d.]+; ([^;)]+)/)?.[1].replace(/ Build.*/, '').trim()
  if (android && android.length > 2 && !/^(mobile|k)$/i.test(android)) return android
  if (/Android/.test(ua)) return 'Android phone'
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua)) return 'iPad'
  if (/Windows/.test(ua)) return 'Windows computer'
  if (/Mac OS/.test(ua)) return 'Mac'
  if (/Linux/.test(ua)) return 'Linux computer'
  return 'Device'
}

// ---------- Tailscale ----------

function tailscaleExe() {
  const known = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe')
  return existsSync(known) ? known : 'tailscale'
}

const runTailscale = (args, timeout = 20000) =>
  new Promise((resolve) => {
    execFile(tailscaleExe(), args, { timeout, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout ?? ''), err: String(stderr ?? '') || (err?.code === 'ENOENT' ? 'not installed' : (err?.message ?? '')) }),
    )
  })

/** Whether Tailscale runs here, this computer's name on the tailnet, and whether the app is passed on to the phone. */
export async function tailscaleStatus(port) {
  const status = await runTailscale(['status', '--json'])
  if (!status.ok && /not installed|ENOENT/.test(status.err)) return { installed: false }
  let name = null
  let state = null
  try {
    const s = JSON.parse(status.out)
    state = s.BackendState ?? null
    name = s.Self?.DNSName?.replace(/\.$/, '') ?? null
  } catch {
    // not running, or not signed in
  }
  const serve = await runTailscale(['serve', 'status', '--json'])
  let served = false
  try {
    const web = JSON.parse(serve.out || '{}').Web ?? {}
    served = Object.entries(web).some(([host, v]) => host.endsWith(`:${HTTPS_PORT}`) && JSON.stringify(v).includes(`127.0.0.1:${port}`))
  } catch {
    // no serve setup
  }
  return { installed: true, running: state === 'Running', state, name, served, address: name ? `https://${name}:${HTTPS_PORT}/` : null }
}

/** Passes https://<this computer>.<tailnet>.ts.net:10000/ on to the app (a Tailscale setting; it stays across restarts). */
export async function tailscaleServe(port) {
  const r = await runTailscale(['serve', '--bg', '--yes', `--https=${HTTPS_PORT}`, `http://127.0.0.1:${port}`], 30000)
  const said = `${r.out}\n${r.err}`.trim()
  return { ok: r.ok, said: said.slice(0, 600), link: said.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0] ?? null }
}

// ---------- the server ----------

/**
 * calls: { name: (ctx, ...args) => value } (the same calls the window makes over IPC); staticFile(path) => { type, body } | null;
 * csv() => text; onChange() runs after the phone changed something. identity() says which copy of the app this is (lib/service.mjs);
 * handover({ now }), given only by the copy without a window, makes it stop so the app itself can take over.
 */
export function createRemote({ store, calls, staticFile, csv, purchasesCsv, onChange, assistant, identity = null, handover = null }) {
  const clients = new Set()
  const remoteData = () => store.get().remote

  const passwordSet = () => !!remoteData().password
  function checkPassword(password) {
    const stored = remoteData().password
    if (!stored || typeof password !== 'string') return false
    const [salt, hash] = stored.split(':')
    return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'))
  }
  function setPassword(password) {
    if (typeof password !== 'string' || password.length < 6) throw new Error('Use at least 6 characters.')
    const salt = randomBytes(16)
    store.setRemote({ password: `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}` })
  }
  function sessionFor(req) {
    const token = cookieOf(req.headers.cookie)
    if (!token) return null
    const id = sha(token)
    const list = remoteData().sessions
    const s = list.find((x) => x.id === id)
    if (!s) return null
    const now = Math.floor(Date.now() / 1000)
    if (now - (s.seen ?? 0) > 3600) {
      s.seen = now
      store.setRemote({ sessions: list })
    }
    return s
  }
  const devices = () => remoteData().sessions.map(({ id, device, at, seen }) => ({ id: id.slice(0, 12), device, at, seen }))
  const forget = (id) => store.setRemote({ sessions: id ? remoteData().sessions.filter((s) => !s.id.startsWith(id)) : [] })

  const send = (res, code, body, headers = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    res.writeHead(code, { 'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store', ...headers })
    res.end(text)
  }
  const readBody = (req, max = 1024 * 1024) =>
    new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (c) => {
        size += c.length
        if (size > max) reject(new Error('Too much data.'))
        else chunks.push(c)
      })
      req.on('end', () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null)
        } catch {
          reject(new Error('Bad request.'))
        }
      })
      req.on('error', reject)
    })

  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://local').pathname
      const remote = isRemote(req)

      if (!path.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Not allowed')
        if (path === '/') return send(res, 302, '', { Location: '/ui/index.html' })
        const f = staticFile(path)
        if (!f) return send(res, 404, 'Not found')
        res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'no-store' })
        return res.end(f.body)
      }

      // Which copy of the app answers here; where its data is, only to the computer itself.
      if (path === '/api/app/identity') {
        const { app = null, mode = null, ...rest } = identity?.() ?? {}
        return send(res, 200, remote ? { app, mode } : { app, mode, ...rest })
      }
      // The app itself is starting and takes over from the copy without a window. Never from another device, and never from a
      // website open on this computer (it cannot add the header).
      if (path === '/api/app/handover' && req.method === 'POST') {
        if (remote || req.headers['x-subs'] !== '1') return send(res, 403, { error: 'This can only be done on the computer.' })
        if (!handover) return send(res, 409, { error: 'This copy is the app itself.' })
        return send(res, 200, handover({ now: !!(await readBody(req, 4096))?.now }))
      }
      if (path === '/api/remote/status') return send(res, 200, { remote, passwordSet: passwordSet(), signedIn: !remote || !!sessionFor(req) })
      if (path === '/api/remote/login' && req.method === 'POST') {
        const body = await readBody(req)
        if (!passwordSet() || !checkPassword(body?.password)) {
          await new Promise((r) => setTimeout(r, 1500)) // slows down guessing
          return send(res, 401, { error: passwordSet() ? 'Wrong password.' : 'Phone access is not set up yet: set a phone password on the computer (Settings › Phone access).' })
        }
        const token = randomBytes(32).toString('hex')
        const now = Math.floor(Date.now() / 1000)
        store.setRemote({ sessions: [...remoteData().sessions, { id: sha(token), device: deviceName(req.headers['user-agent']), at: now, seen: now }] })
        return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${token}; Path=/; Max-Age=${YEAR}; HttpOnly; Secure; SameSite=Lax` })
      }
      if (path === '/api/remote/logout' && req.method === 'POST') {
        const token = cookieOf(req.headers.cookie)
        if (token) store.setRemote({ sessions: remoteData().sessions.filter((s) => s.id !== sha(token)) })
        return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` })
      }

      // The assistant's tools (lib/mcp-relay.mjs, started by Claude Code on this computer, or called by the app itself on a Venice model). JSON only, so a web page can't post here unasked.
      if (path === '/api/tools' || path === '/api/tools/call') {
        if (remote) return send(res, 403, { error: 'Refused.' })
        if (path === '/api/tools') return send(res, 200, { tools: assistant.tools() })
        if (req.method !== 'POST' || !String(req.headers['content-type']).startsWith('application/json')) return send(res, 415, { error: 'JSON only.' })
        const body = await readBody(req)
        return send(res, 200, assistant.callTool(body?.name, body?.arguments ?? {}, body?.chatId))
      }

      if (remote) {
        if (!passwordSet()) return send(res, 403, { error: 'Phone access is not set up: set a phone password on the computer first.', kind: 'login' })
        if (!sessionFor(req)) return send(res, 401, { error: 'Sign in with the phone password.', kind: 'login' })
      }

      // Read-only GETs (a link or EventSource cannot add headers).
      if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
        res.write(': connected\n\n')
        const beat = setInterval(() => res.write(': beat\n\n'), 25000)
        clients.add(res)
        req.on('close', () => {
          clearInterval(beat)
          clients.delete(res)
        })
        return
      }
      const pic = path.match(/^\/api\/images\/([0-9a-f]{40}\.(?:png|jpg|webp|gif))$/)
      if (pic) {
        const file = assistant.imagePath(pic[1])
        if (!file) return send(res, 404, 'Not found')
        res.writeHead(200, { 'Content-Type': imageType(pic[1]), 'Cache-Control': 'private, max-age=31536000, immutable' })
        return res.end(readFileSync(file))
      }
      if (path === '/api/purchases.csv') {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="purchases.csv"`, 'Cache-Control': 'no-store' })
        return res.end(purchasesCsv())
      }
      if (path === '/api/payments.csv') {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="subscription-payments.csv"`, 'Cache-Control': 'no-store' })
        return res.end(csv())
      }

      // Every change needs this header, which another website cannot add without asking first (CORS), so it can't post here.
      if (req.headers['x-subs'] !== '1') return send(res, 403, { error: 'Refused.' })
      const m = path.match(/^\/api\/call\/([a-z]+:[a-z]+)$/i)
      if (!m || req.method !== 'POST' || !Object.hasOwn(calls, m[1])) return send(res, 404, { error: 'Unknown call.' })
      if (remote && LOCAL_ONLY.has(m[1])) return send(res, 403, { error: 'This can only be done on the computer.' })
      const args = (await readBody(req, m[1] === 'chat:send' ? 80 * 1024 * 1024 : 1024 * 1024)) ?? []
      const value = await calls[m[1]]({ remote }, ...(Array.isArray(args) ? args : [args]))
      if (m[1] !== 'state:get' && m[1] !== 'remote:status') onChange()
      return send(res, 200, { ok: true, value: value ?? null })
    } catch (err) {
      if (!res.headersSent) send(res, 400, { error: err.message })
    }
  })

  /** Tells every open phone page to reload its data (no argument), or passes on a chat event. */
  const broadcast = (event) => {
    const line = `data: ${event ? JSON.stringify(event) : 'changed'}\n\n`
    for (const c of clients) c.write(line)
  }

  return { server, broadcast, passwordSet, setPassword, devices, forget }
}
