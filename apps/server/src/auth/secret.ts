import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const FILE = 'secret.key'
const BYTES = 32

/**
 * The server secret signs media links and encrypts stored app passwords.
 * Created once with owner-only permissions; losing it invalidates every signed
 * link, which is a recoverable inconvenience, not data loss.
 */
export function loadOrCreateSecret(configDir: string): Buffer {
  const file = path.join(configDir, FILE)
  try {
    fs.writeFileSync(file, randomBytes(BYTES).toString('hex'), { flag: 'wx', mode: 0o600 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  const hex = fs.readFileSync(file, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(`${file} is not a valid server secret. Delete it to create a new one.`)
  }
  return Buffer.from(hex, 'hex')
}
