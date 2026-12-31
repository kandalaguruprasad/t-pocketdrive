// Where encrypted data is kept. The rest of the app does not know whether it is Telegram or a test folder.
import fs from 'node:fs'
import path from 'node:path'
import { CHUNK } from './crypto.ts'

export interface PutOptions { signal?: AbortSignal; onProgress?: (bytes: number) => void }

export interface Backend {
  /** Stores one part and returns its message number. `size` is the exact encrypted size. */
  putPart(size: number, data: AsyncIterable<Uint8Array>, o?: PutOptions): Promise<number>
  getPart(id: number, o?: { signal?: AbortSignal }): AsyncIterable<Uint8Array>
  /** One encrypted block of a part, for reading from the middle of a file. */
  getChunk(id: number, index: number): Promise<Uint8Array>
  /** Messages that are already gone are not an error. */
  deleteMessages(ids: number[]): Promise<void>
  /** Saved copies of the encrypted file list, newest first. */
  listSnapshots(): Promise<number[]>
  putSnapshot(data: Buffer): Promise<number>
  getSnapshot(id: number): Promise<Buffer>
  isEmpty(): Promise<boolean>
}

/** Simulated storage: a folder on this laptop. Used by the tests and by demo mode. */
export class FolderBackend implements Backend {
  dir: string
  delayMs: number
  constructor(dir: string, delayMs = 0) { this.dir = dir; this.delayMs = delayMs; fs.mkdirSync(dir, { recursive: true }) }

  private list() { return fs.readdirSync(this.dir).filter((f) => /^\d+\.(part|index)$/.test(f)) }
  private next() { return Math.max(0, ...this.list().map((f) => parseInt(f))) + 1 }
  private wait() { return this.delayMs ? new Promise((r) => setTimeout(r, this.delayMs)) : Promise.resolve() }

  async putPart(size: number, data: AsyncIterable<Uint8Array>, o: PutOptions = {}) {
    const id = this.next()
    const file = path.join(this.dir, id + '.part')
    const fd = fs.openSync(file, 'wx')
    let sent = 0
    try {
      for await (const b of data) {
        o.signal?.throwIfAborted()
        fs.writeSync(fd, b)
        sent += b.length
        await this.wait()
        o.onProgress?.(sent)
      }
      o.signal?.throwIfAborted()
      if (sent !== size) throw new Error(`Wrong size: ${sent} instead of ${size}`)
    } catch (e) { fs.closeSync(fd); fs.rmSync(file); throw e }
    fs.closeSync(fd)
    return id
  }

  async *getPart(id: number, o: { signal?: AbortSignal } = {}) {
    for await (const b of fs.createReadStream(path.join(this.dir, id + '.part'), { highWaterMark: 300_000 })) {
      o.signal?.throwIfAborted()
      await this.wait()
      yield b as Buffer
    }
  }

  async getChunk(id: number, index: number) {
    await this.wait()
    const h = await fs.promises.open(path.join(this.dir, id + '.part'))
    try { const r = await h.read(Buffer.alloc(CHUNK), 0, CHUNK, index * CHUNK); return r.buffer.subarray(0, r.bytesRead) } finally { await h.close() }
  }

  async deleteMessages(ids: number[]) {
    for (const id of ids) for (const ext of ['.part', '.index']) fs.rmSync(path.join(this.dir, id + ext), { force: true })
  }
  async listSnapshots() { return this.list().filter((f) => f.endsWith('.index')).map((f) => parseInt(f)).sort((a, b) => b - a) }
  async putSnapshot(data: Buffer) { const id = this.next(); fs.writeFileSync(path.join(this.dir, id + '.index'), data, { flag: 'wx' }); return id }
  async getSnapshot(id: number) { return fs.readFileSync(path.join(this.dir, id + '.index')) }
  async isEmpty() { return this.list().length === 0 }
}

/** Holds back every request until the login was checked. */
export class GatedBackend implements Backend {
  open!: () => void
  fail!: (e: Error) => void
  private inner: Backend
  private ready: Promise<void>
  constructor(inner: Backend) {
    this.inner = inner
    this.ready = new Promise((ok, no) => { this.open = ok; this.fail = no })
    this.ready.catch(() => {})
  }
  async putPart(...a: Parameters<Backend['putPart']>) { await this.ready; return this.inner.putPart(...a) }
  async *getPart(...a: Parameters<Backend['getPart']>) { await this.ready; yield* this.inner.getPart(...a) }
  async getChunk(...a: Parameters<Backend['getChunk']>) { await this.ready; return this.inner.getChunk(...a) }
  async deleteMessages(...a: Parameters<Backend['deleteMessages']>) { await this.ready; return this.inner.deleteMessages(...a) }
  async listSnapshots() { await this.ready; return this.inner.listSnapshots() }
  async getSnapshot(...a: Parameters<Backend['getSnapshot']>) { await this.ready; return this.inner.getSnapshot(...a) }
  async putSnapshot(...a: Parameters<Backend['putSnapshot']>) { await this.ready; return this.inner.putSnapshot(...a) }
  async isEmpty() { await this.ready; return this.inner.isEmpty() }
}
