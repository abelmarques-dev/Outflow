// The boot task: a Windows scheduled task that starts the app without its window
// when the computer starts, before anyone has signed in, so the phone can reach it. It runs lib/background.cmd, which runs
// background.mjs with the app's own program. Adding or removing the task needs administrator rights: Windows asks.
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const TASK_NAME = 'Outflow (background)'
const HERE = dirname(fileURLToPath(import.meta.url))

/** Whether the boot task exists (looking needs no administrator rights). */
export const autostartInstalled = () =>
  new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false)
    execFile('schtasks', ['/query', '/tn', TASK_NAME], { windowsHide: true }, (err) => resolve(!err))
  })

/** Starts the task now (when signing out of Windows: the app in that session ends, this one goes on). Nothing happens without the task. */
export function runAutostartTask() {
  if (process.platform !== 'win32') return
  try {
    spawn('schtasks', ['/run', '/tn', TASK_NAME], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  } catch {
    // no task, or Windows is already closing
  }
}

/** Adds or removes the boot task. Windows asks the user to allow it. The script is lib/autostart.ps1. */
export function setAutostart(on) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('Starting at boot is set up on the Windows computer only.'))
    const script = join(HERE, 'autostart.ps1')
    const launcher = join(HERE, 'background.cmd')
    if (!existsSync(script) || !existsSync(launcher)) return reject(new Error('The background files were not found: rebuild the app.'))
    // The task runs as the person using the app, named here (the elevated window may belong to a separate admin account).
    const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME
    // The elevated window is hidden: what it did is written here, and shown when it fails.
    const log = join(tmpdir(), 'subscriptions-autostart.log')
    rmSync(log, { force: true })
    const inner = `-NoProfile -ExecutionPolicy Bypass -File "${script}" -Action ${on ? 'install' : 'remove'} -TaskName "${TASK_NAME}" -Launcher "${launcher}" -User "${user}" -Log "${log}"`
    const outer = `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '${inner.replace(/'/g, "''")}'; exit $p.ExitCode`
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', outer], { windowsHide: true })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => reject(new Error(`PowerShell could not start: ${e.message}`)))
    child.on('close', async (code) => {
      let said = ''
      try {
        said = readFileSync(log, 'utf8').replace(/^﻿/, '').trim()
      } catch {
        // the elevated window never started
      }
      // Trust what Windows has, not only the exit code.
      if (code === 0 && (await autostartInstalled()) === on) return resolve()
      if (/canceled|cancelled/i.test(err)) return reject(new Error('Windows was not allowed to make the change.'))
      const failed = said.match(/FAILED: (.*)/)?.[1]
      reject(new Error(`The start-up task could not be ${on ? 'added' : 'removed'}${failed ? `: ${failed}` : ` (${code}). ${(said || err).slice(0, 400)}`}`))
    })
  })
}
