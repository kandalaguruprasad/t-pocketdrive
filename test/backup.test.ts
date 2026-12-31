import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { Backup, inside, type BackupFolder, type BackupOptions } from '../src/core/backup.ts'
import { FolderBackend } from '../src/core/backend.ts'
import { Drive } from '../src/core/drive.ts'
import { ROOT } from '../src/core/index.ts'

const PW = 'correct horse battery'
async function setup(t: TestContext, o: Partial<BackupOptions> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcd-backup-')), src = path.join(dir, 'Docs'), cloud = new FolderBackend(path.join(dir, 'cloud'))
  fs.mkdirSync(src)
  const d = new Drive({ backend: cloud, file: path.join(dir, 'index.bin'), syncDelay: { idle: 5, busy: 5 } })
  await d.inspect(); await d.create(PW)
  let saved: BackupFolder[] = []
  const make = (folders = saved, computer = 'PC-1') => {
    const b = new Backup({ drive: d, folders, computer, onFolders: (f) => { saved = f }, times: { settle: 60, again: 0, full: 1e7, missing: 80, retry: 20 }, ...o })
    t.after(() => b.stop())
    return b
  }
  t.after(async () => { await d.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const put = (rel: string, text: string) => { const p = path.join(src, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p }
  /** Paths of all copies, with their contents. */
  const copies = async () => {
    const out: Record<string, string> = {}
    for (const e of d.index.entries.values()) if (e.kind === 'file' && !d.index.isTrashed(e.id)) out[d.index.path(e.id).map((x) => x.name).join('/')] = (await d.content(e.id)).toString()
    return out
  }
  const until = async (f: () => boolean | Promise<boolean>, what: string) => { for (const end = Date.now() + 8000; !(await f()); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('timed out: ' + what) }
  const done = (b: Backup) => until(() => b.status.every((s) => s.state === 'done' && s.last > 0), 'done')
  return { dir, src, cloud, d, make, put, copies, until, done, saved: () => saved }
}

test('copies a folder, skips junk, and does nothing the second time', async (t) => {
  const s = await setup(t), b = s.make()
  s.put('a.txt', 'A'); s.put('sub/deep/ b.txt', 'B'); s.put('empty.txt', ''); s.put('~$a.docx', 'lock'); s.put('desktop.ini', 'x'); s.put('x.tmp', 'x')
  b.add(s.src); await s.done(b)
  assert.deepEqual(await s.copies(), { 'Backup/PC-1/Docs/a.txt': 'A', 'Backup/PC-1/Docs/sub/deep/ b.txt': 'B', 'Backup/PC-1/Docs/empty.txt': '' })
  const before = s.d.rev
  b.now(); await s.done(b); b.stop()
  const again = s.make(); await s.done(again)
  assert.equal(s.d.rev, before, 'nothing was changed or sent again')
})

test('changes are noticed; the old version goes to the recycle bin; deleting here keeps the copy', async (t) => {
  const s = await setup(t), b = s.make(), p = s.put('a.txt', 'one'); s.put('gone.txt', 'keep me')
  b.add(s.src); await s.done(b)
  fs.writeFileSync(p, 'two!'); s.put('new/c.txt', 'C'); fs.rmSync(path.join(s.src, 'gone.txt'))
  await s.until(async () => Object.keys(await s.copies()).length === 3, 'new file')
  await s.until(async () => (await s.copies())['Backup/PC-1/Docs/a.txt'] === 'two!', 'changed file')
  assert.equal((await s.copies())['Backup/PC-1/Docs/gone.txt'], 'keep me')
  assert.deepEqual(s.d.index.bin().map((e) => e.name), ['a.txt'])
  assert.equal(fs.readFileSync(p, 'utf8'), 'two!', 'the original is untouched')
})

test('a file that became a folder, and the other way round', async (t) => {
  const s = await setup(t), b = s.make()
  s.put('x', 'file'); s.put('y/in.txt', 'inside')
  b.add(s.src); await s.done(b); b.stop()
  fs.rmSync(path.join(s.src, 'x')); s.put('x/now.txt', 'folder'); fs.rmSync(path.join(s.src, 'y'), { recursive: true }); s.put('y', 'file now')
  const again = s.make(); await s.done(again)
  assert.deepEqual(await s.copies(), { 'Backup/PC-1/Docs/x/now.txt': 'folder', 'Backup/PC-1/Docs/y': 'file now' })
  assert.deepEqual(s.d.index.bin().map((e) => e.name).sort(), ['x', 'y'])
})

test('Telegram refuses for a while: nothing is lost, and it goes on by itself', async (t) => {
  const s = await setup(t), b = s.make(), real = s.cloud.putPart.bind(s.cloud); let no = 4
  s.cloud.putPart = async (...a) => { if (no-- > 0) throw new Error('Telegram asks for a pause.'); return real(...a) }
  for (let i = 0; i < 6; i++) s.put(`f${i}`, 'n' + i)
  b.add(s.src)
  await s.until(() => !!b.error, 'error shown'); await s.done(b)
  assert.equal(Object.keys(await s.copies()).length, 6); assert.equal(b.error, ''); assert.equal(b.status[0].failed, 0)
  assert.equal(s.d.transfers.filter((x) => x.status !== 'done').length, 0)
})

test('a folder that is not there now (unplugged disk) is waited for, and keeps its copies', async (t) => {
  const s = await setup(t), b = s.make(); s.put('a', 'A')
  b.add(s.src); await s.done(b); b.stop()
  fs.renameSync(s.src, s.src + '-away')
  const again = s.make(); await s.until(() => again.status[0].state === 'missing', 'missing')
  assert.deepEqual(await s.copies(), { 'Backup/PC-1/Docs/a': 'A' })
  fs.writeFileSync(path.join(s.src + '-away', 'b'), 'B'); fs.renameSync(s.src + '-away', s.src)
  await s.until(async () => Object.keys(await s.copies()).length === 2, 'back')
})

test('excluded folders, overlapping folders, and same names from different places', async (t) => {
  const s = await setup(t), hide = path.join(s.src, 'AppData'), b = s.make([], 'PC-1')
  b.stop()
  const c = new Backup({ drive: s.d, folders: [], computer: 'PC-1', exclude: [hide], times: { settle: 60, again: 0 } }); t.after(() => c.stop())
  s.put('AppData/x/secret', 'no'); s.put('ok', 'yes'); fs.mkdirSync(path.join(s.dir, 'other/Docs'), { recursive: true }); fs.writeFileSync(path.join(s.dir, 'other/Docs/ok'), 'second')
  c.add(s.src); await s.done(c); c.add(path.join(s.dir, 'other/Docs')); await s.done(c)
  s.put('AppData/x/more', 'no'); s.put('later', 'L'); await s.until(async () => Object.keys(await s.copies()).length === 3, 'later')
  assert.deepEqual(await s.copies(), { 'Backup/PC-1/Docs/ok': 'yes', 'Backup/PC-1/Docs (2)/ok': 'second', 'Backup/PC-1/Docs/later': 'L' })
  assert.throws(() => c.add(s.src.toUpperCase()), /already backed up/); assert.throws(() => c.add(path.join(s.src, 'sub')), /already part/); assert.throws(() => c.add(s.dir), /inside that folder/); assert.throws(() => c.add(path.parse(s.dir).root), /whole disk/)
  assert.ok(inside('C:\\Ab\\c', 'c:\\aB') && !inside('C:\\Abc', 'C:\\Ab') && inside('C:\\x', 'C:\\'))
  c.remove(s.src); assert.equal(c.status.length, 1); assert.equal((await s.copies())['Backup/PC-1/Docs/ok'], 'yes')
})

test('a copy deleted in the drive comes back while the backup is on', async (t) => {
  const s = await setup(t), b = s.make(); s.put('a', 'A')
  b.add(s.src); await s.done(b)
  s.d.trash([s.d.index.children(ROOT)[0].id]); b.now(); await s.until(async () => Object.keys(await s.copies()).length === 1, 'back')
  assert.deepEqual(await s.copies(), { 'Backup/PC-1/Docs/a': 'A' })
})
