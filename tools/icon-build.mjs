// Renders build/icon.svg into build/icon.png (512 px: window, notifications) and build/icon.ico (16 to 256 px: the exe, taskbar
// and tray). Each size is drawn from the SVG itself, so small sizes stay sharp. The .ico holds PNG images (Windows reads them).
import { app, BrowserWindow } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'build')
const svg = readFileSync(join(dir, 'icon.svg'), 'utf8')
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]

function ico(pngs) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(pngs.length, 4)
  const entries = []
  let offset = 6 + 16 * pngs.length
  for (const { size, data } of pngs) {
    const e = Buffer.alloc(16)
    e.writeUInt8(size >= 256 ? 0 : size, 0)
    e.writeUInt8(size >= 256 ? 0 : size, 1)
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(data.length, 8)
    e.writeUInt32LE(offset, 12)
    offset += data.length
    entries.push(e)
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)])
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false })
  await win.loadURL('data:text/html,<html><body></body></html>')
  // alert: a red dot at the top right (the tray icon while a reminder is waiting).
  const render = (size, alert = false) =>
    win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => {
        const c = document.createElement('canvas')
        c.width = c.height = ${size}
        const g = c.getContext('2d')
        g.imageSmoothingQuality = 'high'
        g.drawImage(img, 0, 0, ${size}, ${size})
        if (${alert}) {
          const r = ${size} * 0.24
          g.beginPath(); g.arc(${size} - r, r, r, 0, Math.PI * 2); g.fillStyle = '#1c1e24'; g.fill()
          g.beginPath(); g.arc(${size} - r, r, r * 0.78, 0, Math.PI * 2); g.fillStyle = '#ff3b3b'; g.fill()
        }
        resolve(c.toDataURL('image/png').split(',')[1])
      }
      img.onerror = () => reject(new Error('the SVG did not load'))
      img.src = 'data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}'
    })`)
  try {
    writeFileSync(join(dir, 'icon.png'), Buffer.from(await render(512), 'base64'))
    const pngs = []
    for (const size of ICO_SIZES) pngs.push({ size, data: Buffer.from(await render(size), 'base64') })
    writeFileSync(join(dir, 'icon.ico'), ico(pngs))
    // The phone's home-screen icons (ui/manifest.webmanifest).
    writeFileSync(join(dir, 'icon-192.png'), Buffer.from(await render(192), 'base64'))
    writeFileSync(join(dir, 'icon-512.png'), Buffer.from(await render(512), 'base64'))
    writeFileSync(join(dir, 'icon-alert.png'), Buffer.from(await render(256, true), 'base64'))
    const alerts = []
    for (const size of ICO_SIZES) alerts.push({ size, data: Buffer.from(await render(size, true), 'base64') })
    writeFileSync(join(dir, 'icon-alert.ico'), ico(alerts))
    console.log(`Wrote icon.png, icon.ico and the alert icons in ${dir}`)
  } catch (err) {
    console.error(err)
    process.exitCode = 1
  }
  app.quit()
})
