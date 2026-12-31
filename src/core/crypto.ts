// All encryption lives here. Nothing leaves the laptop without passing through this file.
//
//  password --scrypt--> wrapping key --AES-256-GCM--> random master key   (the "vault")
//  master key --HKDF--> index key, which encrypts the list of files and folders
//  every uploaded file gets its own random key, stored inside that encrypted list
//
// Files are encrypted in fixed-size chunks. A chunk's position is its nonce, so chunks that are
// changed, reordered or swapped between files fail to decrypt instead of giving wrong data.
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import { gunzipSync, gzip, gzipSync } from 'node:zlib'

const scrypt = promisify<crypto.BinaryLike, crypto.BinaryLike, number, crypto.ScryptOptions, Buffer>(crypto.scrypt)

const TAG = 16
const IV = 12
/** Size of an encrypted chunk: exactly one Telegram upload block. */
export const CHUNK = 512 * 1024
/** File bytes held by one chunk. */
export const PLAIN = CHUNK - TAG
export const MIN_PASSWORD = 10

export interface Vault {
  v: 1
  id: string
  N: number
  r: number
  p: number
  salt: string
  wrapped: string
}

export class WrongPasswordError extends Error {
  constructor() { super('That password is not right.'); this.name = 'WrongPasswordError' }
}
export class DamagedDataError extends Error {
  constructor(message = 'This data is damaged or was changed, so it cannot be opened.') { super(message); this.name = 'DamagedDataError' }
}

export class FileChangedError extends Error {
  constructor() { super('The file changed while it was being uploaded. Try again.'); this.name = 'FileChangedError' }
}

function seal(key: Buffer, plain: Uint8Array, aad: Uint8Array): Buffer {
  const iv = crypto.randomBytes(IV)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(aad)
  return Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()])
}

function unseal(key: Buffer, box: Uint8Array, aad: Uint8Array): Buffer {
  if (box.length < IV + TAG) throw new DamagedDataError()
  const d = crypto.createDecipheriv('aes-256-gcm', key, box.subarray(0, IV), { authTagLength: TAG })
  d.setAAD(aad)
  d.setAuthTag(box.subarray(box.length - TAG))
  try { return Buffer.concat([d.update(box.subarray(IV, box.length - TAG)), d.final()]) }
  catch { throw new DamagedDataError() }
}

// ---------- Vault ----------
const vaultAad = (id: string) => Buffer.from('mcd-vault-v1:' + id)

const stretch = (password: string, v: Pick<Vault, 'N' | 'r' | 'p' | 'salt'>) =>
  scrypt(password.normalize('NFKC'), Buffer.from(v.salt, 'base64'), 32, { N: v.N, r: v.r, p: v.p, maxmem: 512 * 1024 * 1024 })

export async function createVault(password: string): Promise<{ vault: Vault; master: Buffer }> {
  if (password.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`)
  const master = crypto.randomBytes(32)
  const base = { v: 1 as const, id: crypto.randomUUID(), N: 1 << 17, r: 8, p: 1, salt: crypto.randomBytes(16).toString('base64') }
  const wrapped = seal(await stretch(password, base), master, vaultAad(base.id)).toString('base64')
  return { vault: { ...base, wrapped }, master }
}

export async function openVault(vault: Vault, password: string): Promise<Buffer> {
  // The vault description comes from outside, so refuse settings that could freeze the laptop.
  if (vault.v !== 1 || vault.N > 1 << 20 || vault.r > 16 || vault.p > 4) throw new DamagedDataError('This vault was made by a newer version of the app.')
  try { return unseal(await stretch(password, vault), Buffer.from(vault.wrapped, 'base64'), vaultAad(vault.id)) }
  catch (e) { if (e instanceof DamagedDataError) throw new WrongPasswordError(); throw e }
}

// ---------- Index snapshots ----------
const MAGIC = Buffer.from('MCDINDEX1\n')
const indexKey = (master: Buffer) => Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), 'mcd-index-v1', 32))

export function sealIndex(vault: Vault, master: Buffer, json: unknown): Buffer {
  return sealZipped(vault, master, gzipSync(JSON.stringify(json)))
}

/** The same without blocking the app while a long list is compressed. Later changes to `json` do not matter. */
export async function sealIndexAsync(vault: Vault, master: Buffer, json: unknown): Promise<Buffer> {
  return sealZipped(vault, master, await promisify<string, { level: number }, Buffer>(gzip)(JSON.stringify(json), { level: 3 }))
}

function sealZipped(vault: Vault, master: Buffer, zipped: Buffer): Buffer {
  const header = Buffer.from(JSON.stringify(vault))
  const len = Buffer.alloc(4)
  len.writeUInt32BE(header.length)
  const head = Buffer.concat([MAGIC, len, header])
  return Buffer.concat([head, seal(indexKey(master), zipped, head)])
}

function splitIndex(data: Uint8Array) {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const start = MAGIC.length + 4
  if (b.length < start || !b.subarray(0, MAGIC.length).equals(MAGIC)) throw new DamagedDataError('This is not a My Cloud Drive file list.')
  const end = start + b.readUInt32BE(MAGIC.length)
  if (end > b.length) throw new DamagedDataError()
  return { head: b.subarray(0, end), header: b.subarray(start, end), body: b.subarray(end) }
}

/** The vault description is readable without the password: it is what the password unlocks. */
export function readVault(data: Uint8Array): Vault {
  try { return JSON.parse(splitIndex(data).header.toString('utf8')) }
  catch (e) { throw e instanceof DamagedDataError ? e : new DamagedDataError() }
}

export function unsealIndex(master: Buffer, data: Uint8Array): unknown {
  const { head, body } = splitIndex(data)
  return JSON.parse(gunzipSync(unseal(indexKey(master), body, head)).toString('utf8'))
}

// ---------- Small pictures kept on this laptop ----------
const thumbKey = (master: Buffer) => Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), 'mcd-thumb-v1', 32))
export const sealThumb = (master: Buffer, id: string, data: Uint8Array) => seal(thumbKey(master), data, Buffer.from(id))
export const unsealThumb = (master: Buffer, id: string, box: Uint8Array) => unseal(thumbKey(master), box, Buffer.from(id))

// ---------- File contents ----------
/** A new key for every upload attempt. Reusing one with different content would break the encryption. */
export const newFileKey = () => crypto.randomBytes(32)

export const encryptedSize = (plainSize: number) => plainSize + Math.ceil(plainSize / PLAIN) * TAG

function nonce(part: number, chunk: number): Buffer {
  const n = Buffer.alloc(IV)
  n.writeUInt32BE(part, 0)
  n.writeBigUInt64BE(BigInt(chunk), 4)
  return n
}

/** Regroups a stream into blocks of exactly `size` bytes (the last one may be shorter). */
async function* regroup(source: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<Buffer> {
  let block = Buffer.allocUnsafe(size)
  let used = 0
  for await (const piece of source) {
    let at = 0
    while (at < piece.length) {
      const take = Math.min(size - used, piece.length - at)
      block.set(piece.subarray(at, at + take), used)
      used += take
      at += take
      if (used === size) { yield block; block = Buffer.allocUnsafe(size); used = 0 }
    }
  }
  if (used) yield block.subarray(0, used)
}

/** Encrypts one part. Fails if the source does not hold exactly `plainSize` bytes. */
export async function* encryptPart(source: AsyncIterable<Uint8Array>, key: Buffer, part: number, plainSize: number): AsyncGenerator<Buffer> {
  let i = 0, total = 0
  for await (const block of regroup(source, PLAIN)) {
    total += block.length
    if (total > plainSize) break
    const c = crypto.createCipheriv('aes-256-gcm', key, nonce(part, i++))
    yield Buffer.concat([c.update(block), c.final(), c.getAuthTag()])
  }
  if (total !== plainSize) throw new FileChangedError()
}

/** Opens one block. `plainSize` is what it must contain. */
export function decryptChunk(block: Uint8Array, key: Buffer, part: number, chunk: number, plainSize?: number): Buffer {
  if (block.length <= TAG) throw new DamagedDataError()
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce(part, chunk), { authTagLength: TAG })
  d.setAuthTag(block.subarray(block.length - TAG))
  let plain: Buffer
  try { plain = Buffer.concat([d.update(block.subarray(0, block.length - TAG)), d.final()]) }
  catch { throw new DamagedDataError() }
  if (plainSize !== undefined && plain.length !== plainSize) throw new DamagedDataError('Part of this file is missing in Telegram.')
  return plain
}

/** Decrypts one part. Fails on any changed, missing or extra data. */
export async function* decryptPart(source: AsyncIterable<Uint8Array>, key: Buffer, part: number, plainSize: number): AsyncGenerator<Buffer> {
  let i = 0, total = 0
  for await (const block of regroup(source, CHUNK)) {
    const plain = decryptChunk(block, key, part, i++)
    total += plain.length
    yield plain
  }
  if (total !== plainSize) throw new DamagedDataError('Part of this file is missing in Telegram.')
}
