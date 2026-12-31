// Telegram as storage: login by QR code, one private channel, encrypted parts as messages.
// Only the channel created by this app is ever read or changed.
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { IntermediatePacketCodec, Long, MemoryStorage, tl, type ICorePlatform, type Message, type TelegramTransport } from '@mtcute/core'
import { TelegramClient } from '@mtcute/core/client.js'
import { BaseCryptoProvider, type ICryptoProvider } from '@mtcute/core/utils.js'
import { networkMiddlewares } from '@mtcute/core'
import { SIMD_AVAILABLE, ige256Decrypt, ige256Encrypt, initSync } from '@mtcute/wasm'
import { connectTcp } from '@fuman/node'
import type { Backend, PutOptions } from './backend.ts'
import { CHUNK, FileChangedError } from './crypto.ts'

const TITLE = 'My Cloud Drive storage'
/** How the app recognises its own channel. Changing this would hide existing drives. */
const MARK = '#mcd-storage-v1'
const INDEX_TAG = '#mcdindex'
const PARALLEL_DOWNLOADS = 6

export interface ChannelRef { id: number; hash: string }

// ---------- What the Telegram library needs from the computer ----------
class NodeCrypto extends BaseCryptoProvider implements ICryptoProvider {
  initialize() {
    const file = SIMD_AVAILABLE ? 'mtcute-simd.wasm' : 'mtcute.wasm'
    initSync(fs.readFileSync(createRequire(import.meta.url).resolve('@mtcute/wasm/' + file)))
  }
  randomFill(b: Uint8Array) { crypto.randomFillSync(b) }
  sha1(d: Uint8Array) { return crypto.createHash('sha1').update(d).digest() }
  sha256(d: Uint8Array) { return crypto.createHash('sha256').update(d).digest() }
  hmacSha256(d: Uint8Array, key: Uint8Array) { return crypto.createHmac('sha256', key).update(d).digest() }
  pbkdf2(pw: Uint8Array, salt: Uint8Array, n: number, len = 64, algo = 'sha512') {
    return new Promise<Uint8Array>((ok, no) => crypto.pbkdf2(pw, salt, n, len, algo, (e, k) => (e ? no(e) : ok(k))))
  }
  createAesCtr(key: Uint8Array, iv: Uint8Array) {
    const c = crypto.createCipheriv(`aes-${key.length * 8}-ctr`, key, iv)
    return { process: (d: Uint8Array) => c.update(d) as Uint8Array }
  }
  createAesIge(key: Uint8Array, iv: Uint8Array) {
    return { encrypt: (d: Uint8Array) => ige256Encrypt(d, key, iv), decrypt: (d: Uint8Array) => ige256Decrypt(d, key, iv) }
  }
  gzip(d: Uint8Array, max: number) {
    try { return zlib.gzipSync(d, { maxOutputLength: max }) }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return null; throw e }
  }
  gunzip(d: Uint8Array) { return zlib.gunzipSync(d) }
  inflate(d: Uint8Array, max: number) { return zlib.inflateSync(d, { maxOutputLength: max }) }
}

const platform: ICorePlatform = {
  beforeExit: () => () => {},
  // Warnings and errors only, and never their arguments: those can contain private data.
  log: (_c, level, tag, fmt) => { if (level <= 2) console.warn(`[telegram:${tag}] ${fmt}`) },
  getDefaultLogLevel: () => 2,
  getDeviceModel: () => 'My Cloud Drive',
}

const transport: TelegramTransport = {
  async connect(dc, signal) {
    const c = await connectTcp({ address: dc.ipAddress, port: dc.port }, signal)
    c.setNoDelay(true)
    c.setKeepAlive(true)
    return c
  },
  packetCodec: () => new IntermediatePacketCodec(),
}

/** Lets the uploader pull data from a generator, piece by piece. */
function reader(data: AsyncIterable<Uint8Array>) {
  const it = data[Symbol.asyncIterator]()
  let block: Uint8Array = new Uint8Array(0)
  return {
    async read(into: Uint8Array) {
      while (!block.length) {
        const r = await it.next()
        if (r.done) return 0
        block = r.value
      }
      const n = Math.min(into.length, block.length)
      into.set(block.subarray(0, n))
      block = block.subarray(n)
      return n
    },
    async close() { await it.return?.() },
  }
}

// ---------- Account ----------
export interface AccountEvents {
  onConnection: (online: boolean) => void
  onWait: (seconds: number) => void
}

export class TelegramAccount {
  client: TelegramClient

  constructor(apiId: number, apiHash: string, ev: AccountEvents) {
    this.client = new TelegramClient({
      apiId, apiHash, transport, platform,
      crypto: new NodeCrypto(),
      storage: new MemoryStorage(),
      updates: false,
      initConnectionOptions: { deviceModel: 'My Cloud Drive', appVersion: '0.1.0', systemVersion: 'Windows' },
      network: {
        middlewares: networkMiddlewares.basic({ floodWaiter: { maxWait: 10 * 60_000, onBeforeWait: (_ctx, seconds) => { if (seconds >= 5) ev.onWait(seconds) } } }),
      },
    })
    this.client.onConnectionState.add((s) => ev.onConnection(s !== 'offline' && s !== 'connecting'))
    this.client.onError.add((e) => console.warn('[telegram]', e.message))
  }

  /** Returns false when Telegram no longer accepts the saved login. */
  async resume(session: string): Promise<boolean> {
    await this.client.importSession(session, true)
    try { await this.client.getMe(); return true }
    catch (e) { if (tl.RpcError.is(e) && (e.code === 401 || e.is('AUTH_KEY_DUPLICATED'))) return false; throw e }
  }

  async login(o: { onQr: (url: string) => void; onScanned: () => void; password: () => Promise<string>; wrongPassword: () => void; signal: AbortSignal }): Promise<string> {
    await this.client.signInQr({ onUrlUpdated: o.onQr, onQrScanned: o.onScanned, password: o.password, invalidPasswordCallback: o.wrongPassword, abortSignal: o.signal })
    return this.client.exportSession()
  }

  async name() { return (await this.client.getMe()).displayName }
  async logOut() { await this.client.logOut() }
  async close() { await this.client.destroy() }

  /** A channel found earlier, without checking it. */
  backend(ref: ChannelRef) { return new TelegramBackend(this.client, ref) }

  /** Finds this app's channel, or creates it when the account has none. */
  async storage(saved?: ChannelRef): Promise<{ ref: ChannelRef; backend: TelegramBackend }> {
    const open = (ref: ChannelRef) => ({ ref, backend: new TelegramBackend(this.client, ref) })
    if (saved && await this.exists(saved)) return open(saved)
    const mine: ChannelRef[] = []
    for await (const d of this.client.iterDialogs()) {
      const p = d.peer
      if (p.type !== 'chat' || p.chatType !== 'channel' || !p.isCreator || p.username) continue
      if (!(await this.client.getFullChat(p.inputPeer)).bio.includes(MARK)) continue
      if (p.inputPeer._ === 'inputPeerChannel') mine.push({ id: p.inputPeer.channelId, hash: p.inputPeer.accessHash.toString() })
    }
    if (mine.length) return open(mine.sort((a, b) => a.id - b.id)[0])
    if (saved) throw new Error('The storage channel was deleted in Telegram, so its files are gone. To start again with an empty drive, sign out and sign in.')
    const chat = await this.client.createChannel({ title: TITLE, description: `Encrypted files from My Cloud Drive. Do not delete this channel or its messages. ${MARK}` })
    if (chat.inputPeer._ !== 'inputPeerChannel') throw new Error('Telegram did not create the storage channel.')
    return open({ id: chat.inputPeer.channelId, hash: chat.inputPeer.accessHash.toString() })
  }

  private async exists(ref: ChannelRef): Promise<boolean> {
    try {
      const r = await this.client.call({ _: 'channels.getChannels', id: [{ _: 'inputChannel', channelId: ref.id, accessHash: Long.fromString(ref.hash) }] })
      const c = r.chats[0]
      return c?._ === 'channel' && !c.left
    } catch (e) {
      // Only a clear "it is gone" counts. A network problem must not look like a missing drive.
      if (tl.RpcError.is(e) && (e.is('CHANNEL_INVALID') || e.is('CHANNEL_PRIVATE'))) return false
      throw e
    }
  }
}

// ---------- Storage ----------
export class TelegramBackend implements Backend {
  private client: TelegramClient
  private peer: tl.RawInputPeerChannel

  constructor(client: TelegramClient, ref: ChannelRef) {
    this.client = client
    this.peer = { _: 'inputPeerChannel', channelId: ref.id, accessHash: Long.fromString(ref.hash) }
  }

  private async send(size: number, data: AsyncIterable<Uint8Array>, caption: string, o: PutOptions): Promise<number> {
    const src = reader(data)
    const fileName = crypto.randomBytes(12).toString('hex') + '.bin'
    try {
      const file = await this.client.uploadFile({
        file: src, fileName, fileSize: size, fileMime: 'application/octet-stream', partSize: 512,
        abortSignal: o.signal, progressCallback: (n) => o.onProgress?.(n),
      })
      if ((await src.read(new Uint8Array(1))) !== 0) throw new FileChangedError()
      o.signal?.throwIfAborted()
      const m = await this.client.sendMedia(this.peer, { type: 'document', file, fileName, fileMime: 'application/octet-stream' }, { caption, silent: true })
      if (this.document(m).fileSize !== size) {
        await this.deleteMessages([m.id])
        throw new Error('Telegram stored the wrong number of bytes. Try again.')
      }
      return m.id
    } finally { await src.close() }
  }

  private document(m: Message | null) {
    const doc = m?.media?.type === 'document' ? m.media : null
    if (!doc) throw new Error('This file is no longer in Telegram. It may have been deleted from the storage channel.')
    return doc
  }

  putPart(size: number, data: AsyncIterable<Uint8Array>, o: PutOptions = {}) { return this.send(size, data, '', o) }

  private docs = new Map<number, Promise<{ size: number; dcId?: number; location: tl.TypeInputFileLocation }>>()

  /** Where Telegram keeps a file. Remembered, because opening a folder asks for many small pieces. */
  private locate(id: number) {
    let doc = this.docs.get(id)
    if (!doc) {
      doc = this.client.getMessages(this.peer, id).then(([m]) => {
        const d = this.document(m)
        const l = typeof d.location === 'function' ? d.location() : d.location
        return { size: d.fileSize!, dcId: d.dcId, location: l as tl.TypeInputFileLocation }
      })
      if (this.docs.size > 2000) this.docs.clear()
      this.docs.set(id, doc)
      doc.catch(() => { if (this.docs.get(id) === doc) this.docs.delete(id) })
    }
    return doc
  }

  async getChunk(id: number, index: number, signal?: AbortSignal): Promise<Uint8Array> {
    for (let tries = 0; ; tries++) {
      const asked = this.locate(id)
      const doc = await asked
      try {
        const r = await this.client.call(
          { _: 'upload.getFile', location: doc.location, offset: index * CHUNK, limit: CHUNK },
          { dcId: doc.dcId, kind: 'download', maxRetryCount: Infinity, floodSleepThreshold: Infinity, abortSignal: signal },
        )
        if (r._ !== 'upload.file') throw new Error('Telegram sent this file in a way the app does not support yet.')
        return r.bytes
      } catch (e) {
        if (tries >= 3 || !tl.RpcError.is(e)) throw e
        if (e.is('FILE_MIGRATE_%d')) doc.dcId = (e as unknown as { newDc: number }).newDc
        else if (e.text.startsWith('FILE_REFERENCE_')) { if (this.docs.get(id) === asked) this.docs.delete(id) } // links expire after a while
        else throw e
      }
    }
  }

  /** Downloads blocks ahead of time but hands them over in order, keeping only a few in memory. */
  async *getPart(id: number, o: { signal?: AbortSignal } = {}): AsyncGenerator<Uint8Array> {
    const blocks = Math.ceil((await this.locate(id)).size / CHUNK)
    const ahead: Promise<Uint8Array>[] = []
    let next = 0
    const fill = () => {
      while (ahead.length < PARALLEL_DOWNLOADS && next < blocks) {
        const p = this.getChunk(id, next++, o.signal)
        p.catch(() => {}) // reported when its turn comes
        ahead.push(p)
      }
    }
    for (fill(); ahead.length; fill()) {
      o.signal?.throwIfAborted()
      yield await ahead.shift()!
    }
  }

  async deleteMessages(ids: number[]) {
    for (let i = 0; i < ids.length; i += 100) await this.client.deleteMessagesById(this.peer, ids.slice(i, i + 100))
  }

  async listSnapshots(): Promise<number[]> {
    const ids = (ms: Message[]) => ms.filter((m) => m.text === INDEX_TAG && m.media?.type === 'document').map((m) => m.id).sort((a, b) => b - a)
    // Recent messages first: Telegram's search can lag behind new messages.
    const recent = ids(await this.client.getHistory(this.peer, { limit: 100 }))
    return recent.length ? recent : ids(await this.client.searchMessages({ chatId: this.peer, query: INDEX_TAG, limit: 100 }))
  }

  async putSnapshot(data: Buffer) { return this.send(data.length, (async function* () { yield data })(), INDEX_TAG, {}) }

  async getSnapshot(id: number) {
    const out: Uint8Array[] = []
    for await (const b of this.getPart(id)) out.push(b)
    return Buffer.concat(out)
  }

  async isEmpty() {
    return !(await this.client.getHistory(this.peer, { limit: 100 })).some((m) => m.media)
  }
}

export function telegramErrorText(e: unknown): string | null {
  if (!tl.RpcError.is(e)) return null
  if (e.is('API_ID_INVALID') || e.is('API_ID_PUBLISHED_FLOOD')) return 'Telegram did not accept this api_id and api_hash. Check both and try again.'
  if (e.code === 420) return 'Telegram asks for a pause. Try again in a few minutes.'
  if (e.is('CHAT_WRITE_FORBIDDEN') || e.is('CHANNEL_PRIVATE')) return 'The app can no longer use its storage channel.'
  return `Telegram reported a problem (${e.text}).`
}
