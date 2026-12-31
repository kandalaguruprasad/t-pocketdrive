// Downloads the two free tools behind the drive letter, in exactly the versions this app was tested with.
// Anything that is not that very file is refused.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'

async function get(url, sha256) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`Download failed: ${r.status} ${url}`)
  const data = Buffer.from(await r.arrayBuffer())
  if (crypto.createHash('sha256').update(data).digest('hex') !== sha256) throw new Error(`Not the expected file: ${url}. Nothing was saved.`)
  return data
}

fs.mkdirSync('vendor', { recursive: true })
const rclone = 'rclone-v1.76.1-windows-amd64', zip = 'vendor/rclone.zip'
const [a, b] = await Promise.all([
  get(`https://downloads.rclone.org/v1.76.1/${rclone}.zip`, 'dd427474e0cdb8bf1461c742340c893f153ec7bede92e5c1c80659248ec1dfa8'),
  get('https://github.com/winfsp/winfsp/releases/download/v2.2/winfsp-2.2.26323.msi', '36ce01f9eedbbe6842b7fb4bedc79d7d4f71983e8aceb6877b46a07b331c7e19'),
])
fs.writeFileSync(zip, a)
execFileSync(process.env.SystemRoot + '\\System32\\tar.exe', ['-xf', zip, '-C', 'vendor', '--strip-components=1', `${rclone}/rclone.exe`])
fs.rmSync(zip)
fs.writeFileSync('vendor/winfsp.msi', b)
console.log('rclone and the WinFsp installer are in "vendor". Install WinFsp once by opening vendor\\winfsp.msi.')
