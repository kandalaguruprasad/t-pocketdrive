import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FileIndex, ROOT, checkName, safeName } from '../src/core/index.ts'

const file = (msg: number) => ({ size: 1, mtime: 1, key: 'k', parts: [{ msg, size: 1 }] })
const copy = (x: FileIndex) => FileIndex.from(JSON.parse(JSON.stringify(x)))

test('names never clash, whatever the letter case', () => {
  const x = new FileIndex()
  x.addFile(ROOT, 'Photo.jpg', file(1))
  assert.equal(x.addFile(ROOT, 'photo.jpg', file(2)).name, 'photo (2).jpg')
  const f = x.addFolder(ROOT, 'A')
  x.rename(f.id, 'a')
  assert.equal(x.get(f.id).name, 'a')
})

test('unsafe names are refused or made safe', () => {
  for (const n of ['', '  ', 'a/b', 'a\\b', 'con', 'NUL.txt', 'x.', 'a\u0000']) assert.throws(() => checkName(n), n)
  assert.equal(safeName('..\\..\\evil.exe'), '.._.._evil.exe')
  assert.equal(safeName('..'), 'file')
  assert.equal(safeName('aux.txt'), '_aux.txt')
})

test('a folder cannot go inside itself', () => {
  const x = new FileIndex(), a = x.addFolder(ROOT, 'a'), b = x.addFolder(a.id, 'b')
  assert.throws(() => x.move(a.id, b.id))
  assert.throws(() => x.move(a.id, a.id))
})

test('recycle bin: trash, restore, delete for good', () => {
  const x = new FileIndex(), a = x.addFolder(ROOT, 'a'), f = x.addFile(a.id, 'f', file(7))
  assert.throws(() => x.purge(a.id), /recycle bin/)
  x.trash(f.id)
  x.trash(a.id)
  assert.deepEqual(x.bin().map((e) => e.name), ['a'])
  x.restore(f.id) // its folder is still in the bin, so it returns to the top
  assert.deepEqual(x.children(ROOT).map((e) => e.name), ['f'])
  x.purge(a.id)
  assert.equal(x.garbage.size, 0)
  x.trash(f.id)
  x.purge(f.id)
  assert.deepEqual([...x.garbage], [7])
})

test('merging two computers keeps both sides and does not bring deleted files back', () => {
  const base = new FileIndex(), a = base.addFolder(ROOT, 'a'), f = base.addFile(a.id, 'f', file(1)), g = base.addFile(ROOT, 'g', file(2))
  const one = copy(base), two = copy(base)
  one.trash(a.id); one.purge(a.id)            // computer 1 deletes the folder
  const late = two.addFile(a.id, 'late', file(3)) // computer 2 adds a file to it
  two.rename(g.id, 'g2')
  for (const [p, q] of [[copy(one), two], [copy(two), one]]) {
    p.merge(q)
    assert.ok(!p.entries.has(f.id))
    assert.equal(p.get(late.id).parent, ROOT)
    assert.equal(p.get(g.id).name, 'g2')
    assert.deepEqual([...p.garbage], [1])
  }
})

test('folders moved into each other on two computers do not vanish', () => {
  const base = new FileIndex(), a = base.addFolder(ROOT, 'a'), b = base.addFolder(ROOT, 'b')
  const one = copy(base), two = copy(base)
  one.move(a.id, b.id); two.move(b.id, a.id)
  one.merge(two)
  assert.equal(one.children(ROOT).length, 1)
  assert.equal(one.subtree(one.children(ROOT)[0].id).length, 2)
})

test('names used by programs are kept exactly, and still never clash', () => {
  const x = new FileIndex()
  for (const n of [' note.txt', 'aux.report.txt', 'x'.repeat(251) + '.txt', 'cafe\u0301.txt']) assert.equal(x.addFile(ROOT, n, file(1), true).name, n)
  assert.equal(x.addFile(ROOT, 'caf\u00e9.txt', file(2), true).name, 'caf\u00e9 (2).txt', 'both ways of writing \u00e9 are one name')
  for (const n of ['', '.', '..', 'a/b', 'a\\b', 'a\u0000', 'x'.repeat(256)]) assert.throws(() => x.addFile(ROOT, n, file(3), true), n)
  assert.ok(safeName('y'.repeat(400) + '.jpeg').length <= 255 && safeName('y'.repeat(400) + '.jpeg').endsWith('.jpeg'))
})

test('lock files from Office do not fill the recycle bin, real files do go there', () => {
  const x = new FileIndex()
  const lock = x.addFile(ROOT, '~$report.docx', file(1), true), real = x.addFile(ROOT, 'report.docx', file(2), true)
  x.discard(lock.id); x.discard(real.id)
  assert.deepEqual(x.bin().map((e) => e.name), ['report.docx'])
})
