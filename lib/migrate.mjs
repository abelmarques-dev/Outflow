// The app was called "Subscriptions" before: its data lived in <app data>/Subscriptions/data. The first time Outflow starts with
// no data of its own, it copies that folder over (the old one stays, with a note saying where the data went).
import { cpSync, existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function bringOldData(dataDir) {
  const old = join(dirname(dirname(dataDir)), 'Subscriptions', 'data')
  if (existsSync(join(dataDir, 'data.json')) || !existsSync(join(old, 'data.json'))) return false
  cpSync(old, dataDir, { recursive: true })
  try {
    writeFileSync(join(old, 'MOVED.txt'), `This data was copied to ${dataDir} when the app was renamed Outflow. This folder is no longer used.\r\n`)
  } catch {
    // the copy is what matters
  }
  return true
}
