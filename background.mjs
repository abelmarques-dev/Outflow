// Outflow without its window (lib/service.mjs alone): the phone's server, everything the phone can do (the subscriptions, the
// payments, the purchases, the reminders' list, the assistant) and the payments logged as they come due. Runs with the app's own
// program in "Node" mode (ELECTRON_RUN_AS_NODE=1): lib/background.cmd at boot, from the Windows task made in Settings › Phone access,
// so the phone works before anyone has signed in to Windows. It uses the same data as the app; when the app starts (at sign-in), it
// asks this copy to hand over, and this one stops. No tray, no notifications, and no reminders: they are not marked as sent here, so
// they are still waiting for the app when it starts.
import { createWriteStream, existsSync, mkdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))

// Started by the Windows task at boot, before anyone signs in, Windows hasn't loaded the user's profile: "home" is then
// C:\Users\Default (or the system profile), with an empty data folder and no Claude Code login. Point everything back at the real
// profile, found from the account name: the data, Claude Code's login (~/.claude) and its program (~/.vscode/extensions) live there.
if (process.platform === 'win32') {
  const home = homedir()
  const profile = join(process.env.SystemDrive ?? 'C:', '\\Users', userInfo().username)
  const wrong = /[\\/](default|default user|systemprofile|public)$/i.test(home.replace(/[\\/]+$/, '')) || !existsSync(join(home, 'AppData', 'Roaming'))
  if (wrong && existsSync(profile)) {
    process.env.USERPROFILE = profile
    process.env.HOME = profile
    process.env.APPDATA = join(profile, 'AppData', 'Roaming')
    process.env.LOCALAPPDATA = join(profile, 'AppData', 'Local')
    // The assistant's Claude Code sessions are kept by the folder it runs in, under the temp folder: the same one as the app's.
    const temp = join(profile, 'AppData', 'Local', 'Temp')
    if (existsSync(temp)) process.env.TEMP = process.env.TMP = temp
  }
}
// Not the release folder as the current folder: programs started from here (Claude Code) would keep it in use and block rebuilds.
process.chdir(homedir())

// Where Electron keeps the app's things (app.getPath('userData')), worked out by hand: Electron is not loaded in this mode.
const userData = process.platform === 'win32' ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Outflow') : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Outflow')
const dataDir = process.env.SUBS_DATA_DIR || join(userData, 'data')
if (!process.env.SUBS_DATA_DIR) (await import('./lib/migrate.mjs')).bringOldData(dataDir)
const port = Number(process.env.SUBS_PORT) || 47831

// No console here: what is said goes to data/background.log (started afresh each time, and kept under 20 MB).
mkdirSync(dataDir, { recursive: true })
const logPath = join(dataDir, 'background.log')
let log = createWriteStream(logPath, { flags: 'w' })
let written = 0
const write = (chunk) => {
  written += chunk.length
  if (written > 20 * 1024 * 1024) {
    log.end()
    log = createWriteStream(logPath, { flags: 'w' })
    written = 0
  }
  log.write(chunk)
  return true
}
const say = (text) => write(`${new Date().toISOString()} ${text}\n`)
process.stdout.write = write
process.stderr.write = write
process.on('uncaughtException', (err) => say(`uncaught: ${err?.stack ?? err}`))
process.on('unhandledRejection', (err) => say(`unhandled: ${err?.stack ?? err}`))
const leave = (code) => log.end(() => process.exit(code))
say(`Outflow in the background, starting (pid ${process.pid}, data in ${dataDir})`)

try {
  const { createService, sameFolder, whoRuns } = await import('./lib/service.mjs')
  const { findClaudeCode } = await import('./lib/claude.mjs')
  const { isActiveReminder, nowLocal } = await import('./lib/core.mjs')
  // The app itself may be running with this data (the task was started by hand), or closing (signing out of Windows starts this
  // task): wait a while for it to go, and leave it be when it stays.
  let there = await whoRuns(port)
  for (let i = 0; there && sameFolder(there.dataDir, dataDir) && i < 90; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    there = await whoRuns(port)
  }
  if (there && sameFolder(there.dataDir, dataDir)) {
    say(`not needed: Outflow already runs (${there.mode}, pid ${there.pid})`)
    leave(0)
  } else {
    const core = createService({
      mode: 'background',
      dataDir,
      port,
      packaged: /[\\/]resources[\\/]app$/i.test(root),
      exit: () => {
        say('handed over to the app')
        leave(0)
      },
    })
    if (!(await core.start())) {
      // Something else has the port (an older build of the app, say). Without it this copy is of no use, and it must not be a
      // second one using the data: stop (the task tries again in a minute, a few times).
      say(`phone access could not start on port ${port}: stopping`)
      await core.close()
      leave(1)
    } else {
      say(`phone access on 127.0.0.1:${port}`)
      core.work()
      const claude = findClaudeCode()
      const waiting = core.store.get().reminders.filter((r) => isActiveReminder(r, nowLocal())).length
      const found = /[\\/]/.test(claude) ? (existsSync(claude) ? `found (${claude})` : `NOT found at ${claude}`) : `not found in the usual places: trying "${claude}" on the PATH`
      say(`home is ${homedir()}; Claude Code ${found}; ${waiting} reminder(s) due, left for the app`)
    }
  }
} catch (err) {
  say(`not started: ${err?.stack ?? err}`)
  setTimeout(() => leave(1), 200)
}
