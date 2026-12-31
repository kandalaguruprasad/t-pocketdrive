// The drive: opens the vault, keeps the file list saved, and runs uploads and downloads.
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Backend } from './backend.ts'
import { CHUNK, FileChangedError, PLAIN, sealThumb, unsealThumb, createVault, decryptChunk, decryptPart, encryptPart, encryptedSize, newFileKey, openVault, readVault, sealIndex, sealIndexAsync, unsealIndex, type Vault } from './crypto.ts'
import { FileIndex, ROOT, fold, freeName, safeName, type Entry, type IndexData, type Part } from './index.ts'

/** Telegram accepts 4000 blocks per file on free accounts. Staying below leaves some room. */
export const PART_CHUNKS = 3800
const KEEP_SNAPSHOTS = 3

export type TransferStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
export interface Transfer {
  id: string
  kind: 'upload' | 'download'
  name: string
  size: number
  done: number
  status: TransferStatus
  error?: string
  /** Started by the drive letter or the folder backup. Those try again by themselves. */
  fromDrive?: boolean
  /** Started by the folder backup. */
  backup?: boolean
}
interface Job { t: Transfer; run: (t: Transfer, signal: AbortSignal) => Promise<void>; abort: AbortController }

export interface DriveOptions {
  backend: Backend
  /** Encrypted copy of the file list on this laptop. */
  file: string
  onChange?: () => void
  /** A file from this laptop is now in the drive. Its small picture can be made without downloading it. */
  onStored?: (e: Entry, file: string) => void
  partChunks?: number
  parallel?: number
  syncDelay?: { idle: number; busy: number }
}

export class Drive {
  index = new FileIndex()
  vault: Vault | null = null
  /** Set when the last attempt to save the file list to Telegram failed. */
  syncError = ''
  saving = false
  /** Goes up whenever the list of files changes. */
  rev = 0
  private master: Buffer | null = null
  private o: Required<DriveOptions>
  /** Saved lists in Telegram that this app wrote, or already combined with its own. */
  private seen = new Set<number>()
  private dirty = false
  private jobs: Job[] = []
  private chain: Promise<unknown> = Promise.resolve()
  private localTimer: NodeJS.Timeout | null = null
  private syncTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(o: DriveOptions) {
    this.o = { onChange: () => {}, onStored: () => {}, partChunks: PART_CHUNKS, parallel: 2, syncDelay: { idle: 3000, busy: 30_000 }, ...o }
  }

  // ---------- Opening ----------
  private pending: { local: Buffer | null; remote: Buffer | null } | null = null

  /** Looks for an existing drive. Any doubt is an error: guessing "new" could hide the real files. */
  async inspect(): Promise<'new' | 'locked'> {
    let local: Buffer | null = null
    try { local = await fsp.readFile(this.o.file) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    const [newest] = await this.o.backend.listSnapshots()
    const remote = newest ? await this.o.backend.getSnapshot(newest) : null
    if (!local && !remote) {
      if (!(await this.o.backend.isEmpty())) throw new Error('Your storage channel has files in it, but the list of files was not found. Nothing was changed. Try again in a few minutes.')
      return 'new'
    }
    this.vault = readVault(remote ?? local!)
    if (local && remote) {
      let sameVault = false
      try { sameVault = readVault(local).id === this.vault.id } catch { /* damaged local copy: handled below */ }
      if (!sameVault) { await fsp.rename(this.o.file, `${this.o.file}.old-${Date.now()}`); local = null } // never deleted, only set aside
    }
    this.seen = new Set(newest ? [newest] : [])
    this.pending = { local, remote }
    return 'locked'
  }

  /** Opens from the copy on this laptop, without asking Telegram. The first sync brings in anything newer. */
  async openLocal(master: Buffer) {
    const local = await fsp.readFile(this.o.file)
    this.vault = readVault(local)
    unsealIndex(master, local) // throws before anything is changed
    this.seen = new Set()
    this.pending = { local, remote: null }
    await this.unlockWith(master)
  }

  async create(password: string): Promise<Buffer> {
    if (this.vault) throw new Error('This drive already exists.')
    const { vault, master } = await createVault(password)
    this.seen.add(await this.o.backend.putSnapshot(sealIndex(vault, master, this.index.toJSON())))
    this.vault = vault
    this.master = master
    await this.saveLocal()
    this.o.onChange()
    return master
  }

  async unlock(password: string): Promise<Buffer> {
    if (!this.vault) throw new Error('There is nothing to unlock yet.')
    const master = await openVault(this.vault, password)
    await this.unlockWith(master)
    return master
  }

  async unlockWith(master: Buffer) {
    const { local, remote } = this.pending ?? { local: null, remote: null }
    const read = (b: Buffer) => FileIndex.from(unsealIndex(master, b) as IndexData)
    const theirs = remote && read(remote)
    let mine: FileIndex | null = null
    if (local) {
      try { mine = read(local) }
      catch (e) { if (!theirs) throw e; await fsp.rename(this.o.file, `${this.o.file}.old-${Date.now()}`) }
    }
    this.index = mine ?? theirs!
    if (mine && theirs) mine.merge(theirs)
    this.master = master
    this.pending = null
    this.rev++
    await this.saveLocal()
    this.dirty = !theirs || fingerprint(this.index) !== fingerprint(theirs)
    if (this.dirty || this.index.garbage.size) this.scheduleSync()
    void this.tidyThumbs()
    this.o.onChange()
  }

  get unlocked() { return !!this.master }

  // ---------- Saving the file list ----------
  /** Call after every change to the index. */
  private changed() {
    this.dirty = true
    this.rev++
    this.localTimer ??= setTimeout(() => { this.localTimer = null; this.saveLocal().catch((e) => { this.syncError = errorText(e); this.o.onChange() }) }, 300)
    this.scheduleSync()
    this.o.onChange()
  }

  private localChain: Promise<unknown> = Promise.resolve()
  private nextSave: Promise<void> | null = null
  private saveLocal(): Promise<void> {
    if (this.nextSave) return this.nextSave // not started yet, so it will include the latest changes
    const run = this.nextSave = this.localChain.catch(() => {}).then(async () => {
      this.nextSave = null
      if (!this.master) return
      const tmp = this.o.file + '.tmp'
      await fsp.mkdir(path.dirname(this.o.file), { recursive: true })
      const data = await sealIndexAsync(this.vault!, this.master, this.index.toJSON())
      const h = await fsp.open(tmp, 'w')
      try { await h.writeFile(data); await h.sync() } finally { await h.close() }
      await fsp.rename(tmp, this.o.file)
    })
    this.localChain = run
    return run
  }

  private scheduleSync(delay?: number) {
    if (this.closed) return
    this.syncTimer ??= setTimeout(() => {
      this.syncTimer = null
      this.sync().catch(() => this.scheduleSync(20_000))
    }, delay ?? (this.busy ? this.o.syncDelay.busy : this.o.syncDelay.idle))
  }

  /** During transfers the list is saved only now and then. Once they are done, do it soon. */
  private settle() {
    if (!this.syncTimer || this.busy) return
    clearTimeout(this.syncTimer)
    this.syncTimer = null
    this.scheduleSync()
  }

  /** Adds everything from saved lists that were not looked at yet. Returns whether there were any. */
  private async combine(ids: number[]): Promise<boolean> {
    const fresh = ids.filter((id) => !this.seen.has(id)).reverse() // the newest one last
    for (const id of fresh) {
      let theirs: FileIndex
      try { theirs = FileIndex.from(unsealIndex(this.master!, await this.o.backend.getSnapshot(id)) as IndexData) }
      catch (e) {
        if (id === ids[0]) throw e
        continue // an older list: another computer may just have removed it. Tried again next time.
      }
      const before = fingerprint(this.index)
      this.index.merge(theirs)
      this.rev++
      this.seen.add(id)
      const now = fingerprint(this.index)
      if (id === ids[0]) this.dirty = now !== fingerprint(theirs)
      else if (now !== before) this.dirty = true
    }
    return fresh.length > 0
  }

  /** Saves the list to Telegram, first combining any version saved from another computer. */
  sync(): Promise<void> {
    const run = this.chain.catch(() => {}).then(async () => {
      if (!this.master) return
      this.saving = true
      this.o.onChange()
      try {
        // Another computer may save at the same moment, without knowing about this save. So look again after
        // every save: whoever saved last sees the other list and combines the two.
        for (let round = 0; round < 5; round++) {
          const ids = await this.o.backend.listSnapshots()
          const fresh = await this.combine(ids)
          if (round ? !fresh || !this.dirty : !this.dirty && ids.length) break
          this.dirty = false
          try { this.seen.add(await this.o.backend.putSnapshot(await sealIndexAsync(this.vault!, this.master, this.index.toJSON()))) }
          catch (e) { this.dirty = true; throw e }
          await this.o.backend.deleteMessages(ids.slice(KEEP_SNAPSHOTS - 1))
        }
        // Only after the list without them is safely stored.
        const garbage = [...this.index.garbage]
        if (garbage.length && !this.dirty) {
          await this.o.backend.deleteMessages(garbage)
          for (const g of garbage) this.index.garbage.delete(g)
        }
        await this.saveLocal()
        this.syncError = ''
      } catch (e) { this.syncError = errorText(e); throw e }
      finally { this.saving = false; this.o.onChange() }
      if (this.dirty) this.scheduleSync()
    })
    this.chain = run
    return run
  }

  private pollTimer: NodeJS.Timeout | null = null
  /** Looks regularly whether another computer saved something. */
  watchOthers(every: number) {
    if (this.closed) return
    this.pollTimer = setTimeout(async () => {
      try { if (this.unlocked && (await this.o.backend.listSnapshots()).some((id) => !this.seen.has(id)) && !this.closed) await this.sync() }
      catch { /* offline: next time */ }
      this.watchOthers(every)
    }, every)
  }

  get unsaved() { return this.dirty || this.saving }

  /** Stops transfers and saves everything. */
  async close() {
    for (const j of this.jobs) this.cancel(j.t.id)
    await Promise.allSettled([...this.running, ...this.direct])
    this.closed = true
    if (this.pollTimer) clearTimeout(this.pollTimer)
    if (this.localTimer) clearTimeout(this.localTimer)
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.localTimer = this.syncTimer = null
    if (!this.master) return
    await this.saveLocal()
    if (this.dirty || this.index.garbage.size) await this.sync()
    else await this.chain.catch(() => {})
  }

  // ---------- Folders and files ----------
  edit<T>(fn: () => T): T {
    if (!this.master) throw new Error('Unlock your drive first.')
    const r = fn()
    this.changed()
    return r
  }
  newFolder(parent: string, name: string) { return this.edit(() => this.index.addFolder(parent, name)) }
  rename(id: string, name: string) { this.edit(() => this.index.rename(id, name)) }
  move(ids: string[], parent: string) { this.edit(() => ids.forEach((id) => this.index.move(id, parent))) }
  trash(ids: string[]) { this.edit(() => ids.forEach((id) => this.index.trash(id))) }
  restore(ids: string[]) { this.edit(() => ids.forEach((id) => this.index.restore(id))) }
  purge(ids: string[]) { this.edit(() => ids.forEach((id) => this.index.purge(id))) }

  // ---------- Transfers ----------
  get transfers(): Transfer[] { return this.jobs.map((j) => j.t) }
  /** The app runs for weeks: keep only the latest finished transfers. */
  private forgetOld() {
    const done = this.jobs.filter((j) => j.t.status === 'done')
    if (done.length <= 300) return
    const old = new Set(done.slice(0, done.length - 200))
    this.jobs = this.jobs.filter((j) => !old.has(j))
  }
  get busy() { return this.jobs.some((j) => j.t.status === 'running' || j.t.status === 'queued') }
  private running = new Set<Promise<void>>()

  private enqueue(t: Pick<Transfer, 'kind' | 'name' | 'size'>, run: Job['run']) {
    this.jobs.push({ t: { id: crypto.randomUUID(), done: 0, status: 'queued', ...t }, run, abort: new AbortController() })
    this.pump()
  }

  private pump() {
    this.forgetOld()
    while (this.running.size < this.o.parallel) {
      const job = this.jobs.find((j) => j.t.status === 'queued')
      if (!job) break
      job.t.status = 'running'
      job.t.done = 0
      delete job.t.error
      const p: Promise<void> = job.run(job.t, job.abort.signal)
        .then(() => { job.t.status = 'done'; job.t.done = job.t.size })
        .catch((e) => {
          job.t.status = job.abort.signal.aborted ? 'cancelled' : 'failed'
          if (job.t.status === 'failed') job.t.error = errorText(e)
        })
        .finally(() => { this.running.delete(p); this.pump(); this.settle() })
      this.running.add(p)
    }
    this.o.onChange()
  }

  cancel(id: string) {
    const j = this.jobs.find((x) => x.t.id === id)
    if (!j || (j.t.status !== 'queued' && j.t.status !== 'running')) return
    if (j.t.status === 'queued') j.t.status = 'cancelled'
    j.abort.abort(new Error('Cancelled'))
    this.o.onChange()
  }

  retry(id: string) {
    const j = this.jobs.find((x) => x.t.id === id)
    if (!j || j.t.fromDrive || (j.t.status !== 'failed' && j.t.status !== 'cancelled')) return
    j.abort = new AbortController()
    j.t.status = 'queued'
    this.pump()
  }

  clearFinished() {
    this.jobs = this.jobs.filter((j) => j.t.status === 'queued' || j.t.status === 'running')
    this.o.onChange()
  }

  /** Waits until nothing is queued or running. */
  async idle() { while (this.running.size + this.direct.size) await Promise.allSettled([...this.running, ...this.direct]) }

  // ---------- Upload ----------
  private direct = new Set<Promise<void>>()

  /** Stores a file written through the drive letter. An existing file goes to the recycle bin, never lost. */
  async receive(parent: string, name: string, size: number, mtime: number, data: AsyncIterable<Uint8Array>, abort: AbortController): Promise<Entry> {
    const same = (j: Job) => j.t.fromDrive && j.t.name === name && j.t.status !== 'running'
    this.jobs = this.jobs.filter((j) => !same(j)) // Windows is trying again: replace the old line
    this.forgetOld()
    let entry: Entry | undefined
    const t: Transfer = { id: crypto.randomUUID(), kind: 'upload', name, size, done: 0, status: 'running', fromDrive: true }
    const work = this.store(t, abort.signal, (at, n) => take(data, at, n), size, (key, parts) => {
      entry = this.edit(() => {
        for (const x of this.index.children(parent)) if (fold(x.name) === fold(name)) this.index.discard(x.id)
        return this.index.addFile(parent, name, { size, mtime, key, parts }, true)
      })
    }).then(() => { t.status = 'done'; t.done = size }, (e) => {
      t.status = abort.signal.aborted ? 'cancelled' : 'failed'
      if (t.status === 'failed') t.error = errorText(e)
      throw e
    })
    this.jobs.push({ t, run: async () => {}, abort })
    this.direct.add(work)
    this.o.onChange()
    try { await work } finally { this.direct.delete(work); this.settle(); this.o.onChange() }
    // Once Windows hears "done", its own copy may go. So the list must be safely on disk before that.
    await this.saveLocal()
    return entry!
  }

  /** Adds files and folders from this laptop. Returns the shortcuts and special files it skipped. */
  async upload(paths: string[], parent: string): Promise<string[]> {
    const skipped: string[] = []
    for (const p of paths) {
      const st = await fsp.lstat(p)
      if (st.isDirectory()) {
        const folder = this.newFolder(parent, safeName(path.basename(p)))
        const names = await fsp.readdir(p)
        skipped.push(...await this.upload(names.map((n) => path.join(p, n)), folder.id))
      } else if (st.isFile()) {
        this.enqueue({ kind: 'upload', name: path.basename(p), size: st.size }, (t, signal) => this.uploadFile(p, parent, t, signal))
      } else skipped.push(p)
    }
    return skipped
  }

  /** With `replace`, the file takes the place of one with the same name, which goes to the recycle bin. */
  private async uploadFile(file: string, parent: string | (() => string), t: Transfer, signal: AbortSignal, replace = false) {
    const before = await fsp.stat(file)
    t.size = before.size
    let entry: Entry | undefined
    await this.store(t, signal, (at, n) => fs.createReadStream(file, { start: at, end: at + n - 1, highWaterMark: CHUNK }), before.size, async (key, parts) => {
      const after = await fsp.stat(file)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new FileChangedError()
      const home = typeof parent === 'string' ? parent : parent()
      entry = this.edit(() => {
        const name = path.basename(file)
        if (replace) for (const x of this.index.children(home)) if (fold(x.name) === fold(name)) this.index.discard(x.id)
        return this.index.addFile(home, replace ? name : safeName(name), { size: before.size, mtime: Math.round(before.mtimeMs), key, parts }, replace)
      })
    })
    this.o.onStored(entry!, file)
  }

  /** Copies one file for the folder backup. `home` is asked for the drive folder once the file was sent. */
  async backUp(file: string, home: () => string, name: string): Promise<void> {
    if (this.closed) throw new Error('Closed')
    const t: Transfer = { id: crypto.randomUUID(), kind: 'upload', name, size: 0, done: 0, status: 'running', fromDrive: true, backup: true }
    const job: Job = { t, run: async () => {}, abort: new AbortController() }
    const work = this.uploadFile(file, home, t, job.abort.signal, true).then(() => { t.status = 'done'; t.done = t.size }, (e) => {
      this.jobs = this.jobs.filter((j) => j !== job) // the backup shows its own problems
      throw job.abort.signal.aborted ? new Error('Cancelled') : e
    })
    this.jobs.push(job)
    this.forgetOld()
    this.direct.add(work)
    this.o.onChange()
    try { await work } finally { this.direct.delete(work); this.settle(); this.o.onChange() }
  }

  // ---------- Small pictures ----------
  private thumbFile(id: string) { return path.join(this.o.file + '.thumbs', id) }
  /** null when none was made yet; empty when the file has no picture. */
  async thumb(id: string): Promise<Buffer | null> {
    this.index.get(id)
    try { return unsealThumb(this.master!, id, await fsp.readFile(this.thumbFile(id))) } catch { return null }
  }
  async saveThumb(id: string, data: Uint8Array) {
    this.index.get(id) // only for real items: the id becomes a file name
    if (!this.master || data.length > 600_000) return
    await fsp.mkdir(path.dirname(this.thumbFile(id)), { recursive: true })
    await fsp.writeFile(this.thumbFile(id), sealThumb(this.master, id, data))
  }
  /** Removes pictures of files that no longer exist. */
  private async tidyThumbs() {
    const dir = this.o.file + '.thumbs'
    for (const n of await fsp.readdir(dir).catch(() => [])) if (!this.index.entries.has(n)) await fsp.rm(path.join(dir, n), { force: true }).catch(() => {})
  }
  /** A whole file, for making its picture. */
  async content(id: string): Promise<Buffer> {
    const e = this.index.get(id), out: Buffer[] = []
    for await (const b of this.read(e, 0, e.size)) out.push(b)
    return Buffer.concat(out)
  }

  /** Encrypts and sends `total` bytes, then calls `finish`. Leaves nothing behind when it fails. */
  private async store(t: Transfer, signal: AbortSignal, open: (at: number, n: number) => AsyncIterable<Uint8Array> & { destroy?: () => unknown }, total: number, finish: (key: string, parts: Part[]) => void | Promise<void>) {
    const key = newFileKey()
    const parts: Part[] = []
    const partSize = this.o.partChunks * PLAIN
    try {
      for (let at = 0; at < total; at += partSize) {
        const size = Math.min(partSize, total - at)
        const source = open(at, size)
        try {
          const msg = await this.o.backend.putPart(encryptedSize(size), encryptPart(source, key, parts.length, size), {
            signal, onProgress: (n) => { t.done = at + Math.min(n, size); this.o.onChange() },
          })
          parts.push({ msg, size })
        } finally { source.destroy?.() }
      }
      signal.throwIfAborted()
      await finish(key.toString('base64'), parts)
    } catch (e) {
      // Remove what was already sent. If that fails too, it is retried with the next save.
      if (parts.length) { for (const p of parts) this.index.garbage.add(p.msg); this.changed() }
      throw e
    }
  }

  // ---------- Reading a piece of a file ----------
  /** Recently opened blocks, decrypted. Windows reads the same start of a file again and again. */
  private blocks = new Map<string, Promise<Buffer>>()

  private block(e: Entry, part: number, chunk: number): Promise<Buffer> {
    const p = e.parts![part], id = `${p.msg}:${chunk}`
    let b = this.blocks.get(id)
    if (b) this.blocks.delete(id) // moves it to the "recent" end
    else {
      b = this.o.backend.getChunk(p.msg, chunk).then((raw) => decryptChunk(raw, Buffer.from(e.key!, 'base64'), part, chunk, Math.min(PLAIN, p.size - chunk * PLAIN)))
      b.catch(() => { if (this.blocks.get(id) === b) this.blocks.delete(id) })
    }
    this.blocks.set(id, b)
    for (const old of this.blocks.keys()) { if (this.blocks.size <= 48) break; this.blocks.delete(old) }
    return b
  }

  /** Bytes `start` up to (not including) `end`. Reads ahead only once it is clear the reader keeps going. */
  async *read(e: Entry, start: number, end: number): AsyncGenerator<Buffer> {
    const spots: { part: number; chunk: number; at: number }[] = []
    let base = 0
    for (const [part, p] of (e.parts ?? []).entries()) {
      const from = Math.max(0, Math.floor((start - base) / PLAIN)), to = Math.min(Math.ceil(p.size / PLAIN), Math.ceil((end - base) / PLAIN))
      for (let chunk = from; chunk < to; chunk++) spots.push({ part, chunk, at: base + chunk * PLAIN })
      base += p.size
    }
    for (const [i, s] of spots.entries()) {
      for (const next of spots.slice(i + 1, i + 1 + Math.min(i * 2, 6))) void this.block(e, next.part, next.chunk).catch(() => {})
      const b = await this.block(e, s.part, s.chunk)
      yield b.subarray(Math.max(0, start - s.at), Math.min(b.length, end - s.at))
    }
  }

  // ---------- Download ----------
  /** Saves files and folders into `dir`. Never replaces anything that is already there. */
  async download(ids: string[], dir: string) {
    const reserved = new Set<string>()
    const place = (folder: string, name: string) => {
      const free = freeName(safeName(name), (n) => fs.existsSync(path.join(folder, n)) || reserved.has(path.join(folder, n).toLowerCase()))
      reserved.add(path.join(folder, free).toLowerCase())
      return path.join(folder, free)
    }
    const add = async (e: Entry, folder: string) => {
      const target = place(folder, e.name)
      if (e.kind === 'folder') {
        await fsp.mkdir(target)
        for (const c of this.index.children(e.id)) await add(c, target)
      } else this.enqueue({ kind: 'download', name: e.name, size: e.size }, (t, signal) => this.downloadFile(e, target, t, signal))
    }
    for (const id of ids) await add(this.index.get(id), dir)
  }

  private async downloadFile(e: Entry, target: string, t: Transfer, signal: AbortSignal) {
    const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.downloading`
    const key = Buffer.from(e.key ?? '', 'base64')
    const h = await fsp.open(tmp, 'wx')
    try {
      for (const [i, part] of (e.parts ?? []).entries()) {
        for await (const b of decryptPart(this.o.backend.getPart(part.msg, { signal }), key, i, part.size)) {
          signal.throwIfAborted()
          await h.writeFile(b)
          t.done += b.length
          this.o.onChange()
        }
      }
      if (t.done !== e.size) throw new Error('The downloaded file is incomplete.')
      await h.utimes(new Date(), new Date(e.mtime))
      await h.close()
      const dir = path.dirname(target)
      await fsp.rename(tmp, path.join(dir, freeName(path.basename(target), (n) => fs.existsSync(path.join(dir, n)))))
    } catch (err) {
      await h.close().catch(() => {})
      await fsp.rm(tmp, { force: true })
      throw err
    }
  }
}

/** Splits one incoming stream over several parts: each call continues where the last one stopped. */
const rest = new WeakMap<AsyncIterable<Uint8Array>, { it: AsyncIterator<Uint8Array>; left: Uint8Array }>()
async function* take(data: AsyncIterable<Uint8Array>, _at: number, n: number): AsyncGenerator<Uint8Array> {
  let s = rest.get(data)
  if (!s) rest.set(data, s = { it: data[Symbol.asyncIterator](), left: new Uint8Array(0) })
  while (n > 0) {
    if (!s.left.length) {
      const r = await s.it.next()
      if (r.done) return
      s.left = r.value
    }
    const piece = s.left.subarray(0, n)
    s.left = s.left.subarray(piece.length)
    n -= piece.length
    yield piece
  }
}

function fingerprint(x: FileIndex): string {
  return [...x.entries.values()].map((e) => e.id + e.updated).sort().join() + '|' + Object.keys(x.deleted).sort().join()
}

export function errorText(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code
  if (code === 'ENOSPC') return 'Your disk is full.'
  if (code === 'EACCES' || code === 'EPERM') return 'Windows does not allow access to that file or folder.'
  if (code === 'EBUSY') return 'Another program is using that file.'
  if (code === 'ENOENT') return 'The file was moved or deleted.'
  return e instanceof Error ? e.message : String(e)
}

export { ROOT }
