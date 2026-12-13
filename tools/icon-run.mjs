// Starts tools/icon-build.mjs with the project's Electron, outside "run as Node" mode: npm run icon
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const electron = join(here, '..', 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const r = spawnSync(electron, [join(here, 'icon-build.mjs')], { env, stdio: 'inherit' })
process.exit(r.status ?? 1)
