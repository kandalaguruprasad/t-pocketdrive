import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { test } from 'node:test'
import { CHUNK, DamagedDataError, PLAIN, WrongPasswordError, createVault, decryptPart, encryptPart, encryptedSize, newFileKey, openVault, readVault, sealIndex, unsealIndex } from '../src/core/crypto.ts'

async function* pieces(b: Buffer, n: number) { for (let i = 0; i < b.length; i += n) yield b.subarray(i, i + n) }
const all = async (s: AsyncIterable<Uint8Array>) => { const o = []; for await (const b of s) o.push(b); return Buffer.concat(o) }

test('vault opens with the right password only', async () => {
  const { vault, master } = await createVault('correct horse battery')
  assert.deepEqual(await openVault(vault, 'correct horse battery'), master)
  await assert.rejects(openVault(vault, 'correct horse batterz'), WrongPasswordError)
  await assert.rejects(createVault('short'))
  await assert.rejects(openVault({ ...vault, N: 1 << 30 }, 'x'), DamagedDataError)
})

test('files of awkward sizes survive a round trip', async () => {
  for (const size of [1, 15, PLAIN - 1, PLAIN, PLAIN + 1, CHUNK, 2 * PLAIN, 2 * CHUNK + 7]) {
    const data = crypto.randomBytes(size), key = newFileKey()
    const enc = await all(encryptPart(pieces(data, 70_001), key, 3, size))
    assert.equal(enc.length, encryptedSize(size), `size ${size}`)
    assert.ok((await all(decryptPart(pieces(enc, 99_991), key, 3, size))).equals(data), `size ${size}`)
  }
})

test('changed, cut, reordered or swapped data is refused', async () => {
  const size = 3 * PLAIN, data = crypto.randomBytes(size), key = newFileKey()
  const enc = await all(encryptPart(pieces(data, CHUNK), key, 0, size))
  const refuse = (b: Buffer, part = 0, k = key) => assert.rejects(all(decryptPart(pieces(b, CHUNK), k, part, size)), DamagedDataError)
  const flipped = Buffer.from(enc); flipped[CHUNK + 5] ^= 1
  await refuse(flipped)
  await refuse(enc.subarray(0, 2 * CHUNK))
  await refuse(Buffer.concat([enc.subarray(CHUNK, 2 * CHUNK), enc.subarray(0, CHUNK), enc.subarray(2 * CHUNK)]))
  await refuse(enc, 1)
  await refuse(enc, 0, newFileKey())
})

test('a file that grows or shrinks during upload is refused', async () => {
  const data = crypto.randomBytes(1000)
  await assert.rejects(all(encryptPart(pieces(data, 100), newFileKey(), 0, 999)), /changed/)
  await assert.rejects(all(encryptPart(pieces(data, 100), newFileKey(), 0, 1001)), /changed/)
})

test('the saved file list hides names and detects tampering', async () => {
  const { vault, master } = await createVault('correct horse battery')
  const box = sealIndex(vault, master, { name: 'my-secret-name.pdf' })
  assert.ok(!box.includes('my-secret-name'))
  assert.equal(readVault(box).id, vault.id)
  assert.deepEqual(unsealIndex(master, box), { name: 'my-secret-name.pdf' })
  for (const at of [20, box.length - 1]) { const bad = Buffer.from(box); bad[at] ^= 1; assert.throws(() => unsealIndex(master, bad)) }
  assert.throws(() => readVault(Buffer.from('hello')), DamagedDataError)
})
