// npm run dist: stages the app's own files and packages them with Electron.
// Output: release/Outflow-win32-x64/Outflow.exe (quit the running app first: its files are in use; "Outflow.exe --quit"
// also stops the copy without a window, which runs the same program).
import { packager } from '@electron/packager'
import { execSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const stage = join(root, '.stage')

if (process.platform === 'win32') {
  const running = execSync('tasklist /FI "IMAGENAME eq Outflow.exe" /NH', { encoding: 'utf8' })
  if (/Outflow\.exe/i.test(running)) {
    console.error('Outflow is running: right-click its tray icon › Quit (or run "Outflow.exe --quit", which also stops the copy without a window), then build again.')
    process.exit(1)
  }
}

rmSync(stage, { recursive: true, force: true })
mkdirSync(join(stage, 'build'), { recursive: true })
for (const f of ['main.mjs', 'background.mjs', 'preload.cjs']) cpSync(join(root, f), join(stage, f))
for (const d of ['lib', 'ui']) cpSync(join(root, d), join(stage, d), { recursive: true })
for (const f of ['icon.png', 'icon.ico', 'icon-192.png', 'icon-512.png', 'icon-alert.png', 'icon-alert.ico']) cpSync(join(root, 'build', f), join(stage, 'build', f))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: pkg.name, productName: pkg.productName, version: pkg.version, description: pkg.description, type: 'module', main: 'main.mjs' }, null, 2))

const out = await packager({
  dir: stage,
  out: join(root, 'release'),
  name: 'Outflow',
  platform: 'win32',
  arch: 'x64',
  icon: join(root, 'build', 'icon.ico'),
  win32metadata: { FileDescription: 'Outflow', ProductName: 'Outflow' },
  overwrite: true,
  asar: false, // Claude Code starts lib/mcp-relay.mjs with the app's program in Node mode: a plain file is simplest
})
rmSync(stage, { recursive: true, force: true })
console.log(`Done: ${join(out[0], 'Outflow.exe')}`)
