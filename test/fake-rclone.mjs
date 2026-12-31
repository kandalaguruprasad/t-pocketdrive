// Stands in for rclone: checks how it is started, answers the control calls, and "mounts" by writing a file.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
const a = process.argv.slice(2), get = (k) => a[a.indexOf(k) + 1], e = process.env
const cache = get('--cache-dir'), info = path.join(path.dirname(cache), 'fake.json')
if (e.FAKE_FAIL) { console.error('2026/12/31 10:00:00 CRITICAL: Fatal error: ' + e.FAKE_FAIL); process.exit(1) }
const auth = 'Basic ' + Buffer.from(`${e.RCLONE_RC_USER}:${e.RCLONE_RC_PASS}`).toString('base64')
const conf = Object.fromEntries(fs.readFileSync(get('--config'), 'utf8').split('\n').filter((l) => l.includes(' = ')).map((l) => l.split(' = ')))
const url = conf.url, token = conf.bearer_token
const probe = await fetch(url, { method: 'PROPFIND', headers: { Authorization: 'Bearer ' + token, Depth: '1' } })
const log = path.join(path.dirname(cache), 'runs'); fs.appendFileSync(log, a[0] + '\n')
const recovering = a[0] === 'serve'
let queue = recovering ? 1 : 0
const meta = path.join(cache, 'vfsMeta/mcd'); fs.mkdirSync(meta, { recursive: true })
fs.mkdirSync(path.join(cache, 'vfs/mcd'), { recursive: true }); fs.writeFileSync(path.join(cache, 'vfs/mcd/doc'), 'plain text')
if (!recovering) fs.writeFileSync(path.join(meta, 'doc'), JSON.stringify({ Dirty: !!e.FAKE_DIRTY }))
else setTimeout(() => { queue = 0; fs.writeFileSync(path.join(meta, 'doc'), JSON.stringify({ Dirty: false })) }, 700)
http.createServer((q, r) => {
  if (q.headers.authorization !== auth) { r.writeHead(401); return r.end() }
  if (q.url === '/core/quit') { r.end('{}'); fs.writeFileSync(info, JSON.stringify({ quit: true })); setTimeout(() => process.exit(0), 50) }
  else r.end(JSON.stringify({ diskCache: { uploadsInProgress: queue, uploadsQueued: e.FAKE_DIRTY && !recovering ? 3 : 0 } }))
}).listen(Number(get('--rc-addr').split(':')[1]), '127.0.0.1', () => {
  if (!recovering) fs.writeFileSync(info, JSON.stringify({ args: a, status: probe.status, leaked: a.some((x) => x.includes(token) || x.includes(e.RCLONE_RC_PASS)), extra: e.RCLONE_EXTRA ?? null, pid: process.pid }))
})
