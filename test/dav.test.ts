import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { FolderBackend } from '../src/core/backend.ts'
import { PLAIN } from '../src/core/crypto.ts'
import { DriveServer } from '../src/core/dav.ts'
import { Drive } from '../src/core/drive.ts'
import { ROOT } from '../src/core/index.ts'

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcd-dav-'))
  const cloud = new FolderBackend(path.join(dir, 'cloud'))
  const d = new Drive({ backend: cloud, file: path.join(dir, 'index.bin'), partChunks: 2, syncDelay: { idle: 5, busy: 5 } })
  await d.inspect(); await d.create('correct horse battery')
  const s = new DriveServer(d), port = await s.listen()
  t.after(async () => { await s.close(); await d.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const ask = (method: string, p: string, o: { body?: Buffer; headers?: Record<string, string>; token?: string } = {}) => new Promise<{ status: number; body: Buffer; headers: http.IncomingHttpHeaders }>((ok, no) => {
    const q = http.request({ host: '127.0.0.1', port, method, path: p.split('/').map(encodeURIComponent).join('/'), agent: false, headers: { Authorization: `Bearer ${o.token ?? s.token}`, ...(o.body ? { 'Content-Length': o.body.length } : {}), ...o.headers } }, (a) => {
      const b: Buffer[] = []
      a.on('data', (x) => b.push(x)); a.on('end', () => ok({ status: a.statusCode!, body: Buffer.concat(b), headers: a.headers })); a.on('error', no)
    })
    q.on('error', no); q.end(o.body)
  })
  const names = (id = ROOT) => d.index.children(id).map((e) => e.name).sort()
  return { d, s, ask, names, cloud, port }
}

test('nothing works without the secret', async (t) => {
  const { ask, names } = await setup(t)
  for (const m of ['PROPFIND', 'GET', 'PUT', 'DELETE', 'MKCOL']) assert.equal((await ask(m, '/x', { token: 'wrong' })).status, 401)
  assert.equal((await ask('PUT', '/x', { token: '', body: Buffer.from('a') })).status, 401)
  assert.deepEqual(names(), [])
})

test('write, list and read back whole files and any piece of them', async (t) => {
  const { ask, d } = await setup(t)
  assert.equal((await ask('MKCOL', '/Föld & er')).status, 201)
  assert.equal((await ask('MKCOL', '/no/where')).status, 409)
  const big = crypto.randomBytes(5 * PLAIN + 123) // three parts
  assert.equal((await ask('PUT', '/Föld & er/big #1.bin', { body: big, headers: { 'X-OC-Mtime': '1000000000' } })).status, 201)
  assert.equal((await ask('PUT', '/empty', { body: Buffer.alloc(0) })).status, 201)
  const list = (await ask('PROPFIND', '/Föld & er/', { headers: { Depth: '1' } })).body.toString()
  assert.match(list, /big%20%231\.bin/); assert.match(list, new RegExp(`getcontentlength>${big.length}<`)); assert.match(list, /Sun, 09 Sep 2001 01:46:40 GMT/)
  assert.equal(d.index.children(ROOT).length, 2)
  // Names ignore upper and lower case, like Windows.
  const read = (range?: string) => ask('GET', '/föld & ER/BIG #1.bin', range ? { headers: { Range: range } } : {})
  const whole = await read()
  assert.equal(whole.status, 200); assert.ok(whole.body.equals(big))
  for (const [a, b] of [[0, 0], [PLAIN - 1, PLAIN], [2 * PLAIN - 5, 2 * PLAIN + 5], [1000, 4 * PLAIN + 9], [5 * PLAIN, big.length - 1]]) {
    const r = await read(`bytes=${a}-${b}`)
    assert.equal(r.status, 206); assert.equal(r.headers['content-range'], `bytes ${a}-${b}/${big.length}`)
    assert.ok(r.body.equals(big.subarray(a, b + 1)), `${a}-${b}`)
  }
  assert.ok((await read('bytes=-7')).body.equals(big.subarray(-7)))
  assert.equal((await read(`bytes=${big.length}-`)).status, 416)
  assert.equal((await ask('GET', '/empty')).body.length, 0)
  assert.equal((await ask('GET', '/missing')).status, 404)
})

test('replacing and deleting keep the old file in the recycle bin', async (t) => {
  const { ask, d, names } = await setup(t)
  await ask('PUT', '/a.txt', { body: Buffer.from('one') })
  assert.equal((await ask('PUT', '/A.txt', { body: Buffer.from('two') })).status, 204)
  assert.equal((await ask('GET', '/a.txt')).body.toString(), 'two')
  assert.deepEqual(d.index.bin().map((e) => e.name), ['a.txt'])
  // How Word saves: write a new file, move the old one away, move the new one in.
  await ask('PUT', '/tmp1', { body: Buffer.from('three') })
  assert.equal((await ask('MOVE', '/tmp1', { headers: { Destination: 'http://127.0.0.1/a.txt', Overwrite: 'T' } })).status, 201)
  assert.deepEqual(names(), ['a.txt']); assert.equal((await ask('GET', '/a.txt')).body.toString(), 'three')
  assert.equal(d.index.bin().length, 2)
  // Windows deletes a folder piece by piece. It must come back whole.
  await ask('MKCOL', '/F'); await ask('MKCOL', '/F/in'); await ask('PUT', '/F/in/x', { body: Buffer.from('x') }); await ask('PUT', '/F/y', { body: Buffer.from('y') })
  for (const p of ['/F/in/x', '/F/in', '/F/y', '/F']) assert.equal((await ask('DELETE', p)).status, 204)
  const f = d.index.bin().find((e) => e.name === 'F')!
  assert.ok(f); assert.equal(d.index.bin().length, 3)
  d.restore([f.id])
  assert.equal((await ask('GET', '/F/in/x')).body.toString(), 'x'); assert.equal((await ask('GET', '/F/y')).body.toString(), 'y')
  assert.equal((await ask('MOVE', '/F', { headers: { Destination: '/F/in/F' } })).status >= 400, true)
  assert.equal((await ask('DELETE', '/')).status, 403)
  assert.equal((await ask('PUT', '/bad\\name', { body: Buffer.from('x') })).status, 400)
  // File Explorer shows this as a look-alike character, and rclone turns it back.
  assert.equal((await ask('PUT', '/Why?.txt', { body: Buffer.from('x') })).status, 201); assert.ok(names().includes('Why?.txt'))
})

test('a cut-off copy leaves nothing behind and keeps the old file', async (t) => {
  const { ask, d, s, cloud, port } = await setup(t)
  await ask('PUT', '/doc', { body: Buffer.from('good') })
  await new Promise<void>((ok) => {
    const q = http.request({ host: '127.0.0.1', port, method: 'PUT', path: '/doc', headers: { Authorization: `Bearer ${s.token}`, 'Content-Length': 6 * PLAIN } })
    q.on('error', () => ok()); q.write(crypto.randomBytes(3 * PLAIN)); setTimeout(() => q.destroy(new Error('cut')), 150)
  })
  await d.idle(); await new Promise((r) => setTimeout(r, 100)); await d.sync()
  assert.equal((await ask('GET', '/doc')).body.toString(), 'good')
  assert.equal(fs.readdirSync(cloud.dir).filter((f) => f.endsWith('.part')).length, 1)
  const failed = d.transfers.find((x) => x.status === 'cancelled')!
  assert.ok(failed); d.retry(failed.id)
  assert.equal(failed.status, 'cancelled', 'the app cannot repeat what Windows sent')
})

test('damaged data gives an error, never wrong contents', async (t) => {
  const { ask, d, cloud } = await setup(t)
  await ask('PUT', '/f', { body: crypto.randomBytes(1000) })
  const file = path.join(cloud.dir, d.index.children(ROOT)[0].parts![0].msg + '.part'), raw = fs.readFileSync(file)
  raw[500] ^= 1; fs.writeFileSync(file, raw)
  assert.equal((await ask('GET', '/f')).status, 422)
})
