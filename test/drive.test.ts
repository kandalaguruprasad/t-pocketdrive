import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { FolderBackend, GatedBackend } from '../src/core/backend.ts'
import { PLAIN, WrongPasswordError } from '../src/core/crypto.ts'
import { Drive } from '../src/core/drive.ts'
import { ROOT } from '../src/core/index.ts'

const PW = 'correct horse battery'
function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcd-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cloud = new FolderBackend(path.join(dir, 'cloud'))
  const src = path.join(dir, 'src'), out = path.join(dir, 'out')
  fs.mkdirSync(src); fs.mkdirSync(out)
  const make = (name = 'pc1') => new Drive({ backend: cloud, file: path.join(dir, name, 'index.bin'), partChunks: 2, syncDelay: { idle: 5, busy: 5 } })
  const write = (name: string, size: number) => { const p = path.join(src, name), b = crypto.randomBytes(size); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, b); return { p, b } }
  return { dir, cloud, src, out, make, write }
}
const messages = (c: FolderBackend) => fs.readdirSync(c.dir).filter((f) => f.endsWith('.part')).length
const ok = (d: Drive) => assert.deepEqual(d.transfers.filter((x) => x.status !== 'done').map((x) => [x.name, x.status, x.error]), [])

test('upload a folder, open it on another laptop, download it', async (t) => {
  const s = setup(t), d = s.make()
  assert.equal(await d.inspect(), 'new')
  await d.create(PW)
  const big = s.write('Trip/big.bin', 5 * PLAIN + 123), small = s.write('Trip/sub/ünï code.txt', 40), empty = s.write('Trip/empty', 0)
  fs.utimesSync(small.p, 1e9, 1e9)
  await d.upload([path.join(s.src, 'Trip')], ROOT)
  await d.idle(); ok(d)
  await d.close()
  assert.equal(messages(s.cloud), 4) // big = 3 parts, small = 1, empty = none
  for (const f of fs.readdirSync(s.cloud.dir)) {
    const raw = fs.readFileSync(path.join(s.cloud.dir, f))
    assert.ok(!raw.includes('Trip') && !raw.includes('big.bin'), 'names must not be visible')
    assert.ok(!raw.includes(small.b), 'contents must not be visible')
  }
  const e = s.make('pc2')
  assert.equal(await e.inspect(), 'locked')
  await assert.rejects(e.unlock('not the password'), WrongPasswordError)
  await e.unlock(PW)
  for (let i = 0; i < 2; i++) await e.download(e.index.children(ROOT).map((x) => x.id), s.out)
  await e.idle(); ok(e)
  for (const top of ['Trip', 'Trip (2)']) for (const f of [big, small, empty]) {
    assert.ok(fs.readFileSync(path.join(s.out, top, path.relative(path.join(s.src, 'Trip'), f.p))).equals(f.b))
  }
  assert.equal(fs.statSync(path.join(s.out, 'Trip/sub/ünï code.txt')).mtimeMs, 1e12)
  await e.close()
})

test('deleting for good removes the data; the recycle bin does not', async (t) => {
  const s = setup(t), d = s.make()
  await d.inspect(); await d.create(PW)
  await d.upload([s.write('a', 10).p, s.write('b', 10).p], ROOT)
  await d.idle(); ok(d)
  const a = d.index.children(ROOT).find((x) => x.name === 'a')!
  d.trash([a.id]); await d.sync()
  assert.equal(messages(s.cloud), 2)
  d.purge([a.id]); await d.sync()
  assert.equal(messages(s.cloud), 1)
  await d.close()
})

test('two laptops at once: both changes survive', async (t) => {
  const s = setup(t), a = s.make('a'), b = s.make('b')
  await a.inspect(); await a.create(PW)
  await b.inspect(); await b.unlock(PW)
  a.newFolder(ROOT, 'from a'); b.newFolder(ROOT, 'from b')
  await a.sync(); await b.sync(); await a.sync()
  for (const d of [a, b]) assert.deepEqual(d.index.children(ROOT).map((x) => x.name).sort(), ['from a', 'from b'])
  await a.close(); await b.close()
  assert.ok((await s.cloud.listSnapshots()).length <= 3)
})

test('two laptops saving at the same moment: the later one brings in the change it missed', async (t) => {
  const s = setup(t), a = s.make('a'), b = s.make('b')
  await a.inspect(); await a.create(PW)
  await b.inspect(); await b.unlock(PW); await b.sync()
  b.newFolder(ROOT, 'from b')
  // Laptop A saves in the middle of B's save: after B looked for newer lists, before B wrote its own.
  const put = s.cloud.putSnapshot.bind(s.cloud); let first = true
  s.cloud.putSnapshot = async (data) => { if (first) { first = false; a.newFolder(ROOT, 'from a'); await a.sync() } return put(data) }
  await b.sync()
  assert.deepEqual(b.index.children(ROOT).map((x) => x.name).sort(), ['from a', 'from b'])
  // A third computer sees both, without either laptop doing anything more.
  const c = s.make('c'); await c.inspect(); await c.unlock(PW)
  assert.deepEqual(c.index.children(ROOT).map((x) => x.name).sort(), ['from a', 'from b'])
  for (const d of [a, b, c]) await d.close()
})

test('changes from another computer arrive by themselves', async (t) => {
  const s = setup(t), a = s.make('a'), b = s.make('b')
  await a.inspect(); await a.create(PW); await b.inspect(); await b.unlock(PW); await b.sync()
  a.watchOthers(30); b.watchOthers(30)
  await a.upload([s.write('from a', 10).p], ROOT); b.newFolder(ROOT, 'from b')
  const both = (d: Drive) => d.index.children(ROOT).map((x) => x.name).sort().join() === 'from a,from b'
  for (const end = Date.now() + 8000; !(both(a) && both(b)); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, 'both have both')
  await a.sync(); await b.sync() // then it must come to rest, not send lists back and forth
  await new Promise((r) => setTimeout(r, 300)); const n = (await s.cloud.listSnapshots())[0]
  await new Promise((r) => setTimeout(r, 400)); assert.equal((await s.cloud.listSnapshots())[0], n)
  await a.close(); await b.close()
})

test('small pictures are kept encrypted, and removed with their file', async (t) => {
  const s = setup(t), d = s.make(), stored: string[] = []
  ;(d as any).o.onStored = (e: { name: string }, f: string) => stored.push(e.name + '|' + path.basename(f))
  await d.inspect(); const key = await d.create(PW)
  await d.upload([s.write('p.jpg', 10).p], ROOT); await d.idle(); assert.deepEqual(stored, ['p.jpg|p.jpg'])
  const id = d.index.children(ROOT)[0].id, dir = path.join(s.dir, 'pc1', 'index.bin.thumbs')
  assert.equal(await d.thumb(id), null)
  await d.saveThumb(id, Buffer.from('tiny picture')); assert.equal((await d.thumb(id))!.toString(), 'tiny picture')
  assert.ok(!fs.readFileSync(path.join(dir, id)).includes('tiny picture'))
  await assert.rejects(d.saveThumb('../evil', Buffer.from('x'))); await assert.rejects(d.thumb('../index.bin'))
  d.trash([id]); d.purge([id]); await d.close()
  const again = s.make(); await again.inspect(); await again.unlockWith(key)
  for (const end = Date.now() + 5000; fs.readdirSync(dir).length; await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, 'removed')
  await again.close()
})

test('a crash before the list reached the cloud loses nothing', async (t) => {
  const s = setup(t), d = s.make()
  await d.inspect(); await d.create(PW)
  s.cloud.putSnapshot = async () => { throw new Error('offline') }
  await d.upload([s.write('a', 10).p], ROOT); await d.idle()
  await assert.rejects(d.close()) // offline, but saved on this laptop
  assert.match(d.syncError, /offline/)
  delete (s.cloud as Partial<FolderBackend>).putSnapshot
  const again = s.make()
  await again.inspect(); await again.unlock(PW)
  assert.equal(again.index.children(ROOT).length, 1)
  await again.close()
  const other = s.make('pc2')
  await other.inspect(); await other.unlock(PW)
  assert.equal(other.index.children(ROOT).length, 1)
  await other.close()
})

test('a missing file list is an error, never a fresh empty drive', async (t) => {
  const s = setup(t), d = s.make()
  await d.inspect(); await d.create(PW)
  await d.upload([s.write('a', 10).p], ROOT); await d.idle(); await d.close()
  await s.cloud.deleteMessages(await s.cloud.listSnapshots())
  await assert.rejects(s.make('pc2').inspect(), /list of files was not found/)
  const same = s.make() // the first laptop still has its copy and puts it back
  await same.inspect(); await same.unlock(PW); await same.close()
  assert.equal((await s.cloud.listSnapshots()).length, 1)
})

test('damaged data fails the download and leaves no file behind', async (t) => {
  const s = setup(t), d = s.make()
  await d.inspect(); await d.create(PW)
  await d.upload([s.write('a', 3 * PLAIN).p], ROOT); await d.idle()
  const f = d.index.children(ROOT)[0], raw = path.join(s.cloud.dir, f.parts![1].msg + '.part'), b = fs.readFileSync(raw)
  b[100] ^= 1; fs.writeFileSync(raw, b)
  await d.download([f.id], s.out); await d.idle()
  assert.equal(d.transfers.at(-1)!.status, 'failed')
  assert.deepEqual(fs.readdirSync(s.out), [])
  b[100] ^= 1; fs.writeFileSync(raw, b)
  d.retry(d.transfers.at(-1)!.id); await d.idle()
  assert.equal(d.transfers.at(-1)!.status, 'done')
  assert.deepEqual(fs.readdirSync(s.out), ['a'])
  await d.close()
})

test('cancelling an upload removes the parts already sent', async (t) => {
  const s = setup(t), d = s.make()
  await d.inspect(); await d.create(PW)
  s.cloud.delayMs = 5
  await d.upload([s.write('a', 9 * PLAIN).p], ROOT)
  while (messages(s.cloud) < 3) await new Promise((r) => setTimeout(r, 2))
  d.cancel(d.transfers[0].id); await d.idle()
  assert.equal(d.transfers[0].status, 'cancelled')
  await d.close()
  assert.equal(messages(s.cloud), 0)
  assert.equal(d.index.stats().files, 0)
})

test('opens without a connection, then combines with what another laptop did', async (t) => {
  const s = setup(t), a = s.make('pc1')
  await a.inspect(); const master = await a.create(PW)
  a.newFolder(ROOT, 'old'); await a.close()
  const b = s.make('pc2'); await b.inspect(); await b.unlock(PW); b.newFolder(ROOT, 'from pc2'); await b.close()
  const gate = new GatedBackend(s.cloud), open = () => new Drive({ backend: gate, file: path.join(s.dir, 'pc1', 'index.bin'), syncDelay: { idle: 5, busy: 5 } })
  const names = (d: Drive) => d.index.children(ROOT).map((e) => e.name).sort()
  const c = open()
  await assert.rejects(c.openLocal(crypto.randomBytes(32)))
  await c.openLocal(master)
  assert.deepEqual(names(c), ['old'])
  c.newFolder(ROOT, 'made offline')
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(c.unsaved)
  gate.open(); await c.sync()
  assert.deepEqual(names(c), ['from pc2', 'made offline', 'old'])
  await c.close()
  // Nothing new: starting again must not write yet another copy of the list.
  const before = await s.cloud.listSnapshots(), d = open()
  await d.openLocal(master); await d.sync(); await d.close()
  assert.deepEqual(await s.cloud.listSnapshots(), before)
  const e = s.make('pc2'); await e.inspect(); await e.unlock(PW); assert.deepEqual(names(e), ['from pc2', 'made offline', 'old']); await e.close()
})

test('closing while offline is quick and keeps the changes', async (t) => {
  const s = setup(t), a = s.make('pc1')
  await a.inspect(); const master = await a.create(PW); await a.close()
  const gate = new GatedBackend(s.cloud), b = new Drive({ backend: gate, file: path.join(s.dir, 'pc1', 'index.bin') })
  await b.openLocal(master); b.newFolder(ROOT, 'kept')
  gate.fail(new Error('offline'))
  await assert.rejects(b.close(), /offline/)
  const c = s.make('pc1'); await c.inspect(); await c.unlock(PW)
  assert.deepEqual(c.index.children(ROOT).map((e) => e.name), ['kept']); await c.close()
})
