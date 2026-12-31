// Copies chosen folders of this computer to the drive, and keeps the copies up to date.
// One direction only: nothing on this computer is ever changed, and deleting a file here keeps its copy.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { FileChangedError } from './crypto.ts'
import { errorText, type Drive } from './drive.ts'
import { ROOT, fold, type Entry } from './index.ts'

/** `target` is the drive folder that holds the copy. */
export interface BackupFolder { path: string; target: string }
export interface BackupStatus extends BackupFolder {
  state: 'checking' | 'saving' | 'done' | 'missing'
  /** Files still to be copied. */
  left: number
  /** Files that could not be copied, a few of them by name. */
  failed: number
  problems: { file: string; why: string }[]
  /** Files that OneDrive keeps online only, so they are not on this computer. */
  online: number
  /** When everything was last found to be copied. */
  last: number
}
export interface BackupOptions {
  drive: Drive
  folders: BackupFolder[]
  /** Copies go to Backup / <computer> / <folder>. */
  computer: string
  /** Folders that are never copied, such as this app's own data. */
  exclude?: string[]
  onChange?: () => void
  /** Turns an error into words for the user. */
  explain?: (e: unknown) => string
  /** The list of folders changed and has to be saved. */
  onFolders?: (f: BackupFolder[]) => void
  /** Milliseconds, shorter in tests. */
  times?: Partial<typeof TIMES>
}
const TIMES = {
  /** Wait after a change, because programs often write a file several times. */
  settle: 4000,
  /** A file that changes all the time is copied at most this often. */
  again: 10 * 60_000,
  /** Look at everything again, in case Windows did not report a change. */
  full: 60 * 60_000,
  /** A folder on a disk that is not plugged in. */
  missing: 30_000,
  /** After a problem with Telegram, doubled each time. */
  retry: 5000,
}
const PARALLEL = 2
const JUNK = /^(~\$.*|\.~lock\..*#|desktop\.ini|thumbs\.db|.*\.(tmp|crdownload|part|partial))$/i
const JUNK_FOLDER = /^(\$recycle\.bin|system volume information)$/i

const low = (p: string) => path.resolve(p).toLowerCase()
/** True when `inner` is `outer` or somewhere inside it. */
export const inside = (inner: string, outer: string) => { const o = low(outer), i = low(inner); return i === o || i.startsWith(o.endsWith(path.sep) ? o : o + path.sep) }

interface Job {
  f: BackupFolder
  /** Relative path of a file to copy, and the earliest time to do it. */
  todo: Map<string, number>
  active: Set<string>
  failed: Map<string, string>
  online: Set<string>
  scanning: number
  missing: boolean
  last: number
  changed: Set<string>
  watcher: fs.FSWatcher | null
  timers: { change?: NodeJS.Timeout; full?: NodeJS.Timeout }
  gone: boolean
}

export class Backup {
  private o: BackupOptions
  private times: typeof TIMES
  private jobs: Job[] = []
  private stopped = false
  private exclude: Set<string>
  private uploaded = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null
  private wait = 0
  private fails = 0
  /** Set while Telegram refuses uploads. */
  error = ''

  constructor(o: BackupOptions) {
    this.o = o
    this.times = { ...TIMES, ...o.times }
    this.exclude = new Set((o.exclude ?? []).map(low))
    for (const f of o.folders) this.begin(f)
  }

  get status(): BackupStatus[] {
    return this.jobs.map((j) => {
      const left = j.todo.size + j.active.size
      return { ...j.f, state: j.missing ? 'missing' : left ? 'saving' : j.scanning ? 'checking' : 'done', left, failed: j.failed.size, problems: [...j.failed].slice(0, 5).map(([file, why]) => ({ file, why })), online: j.online.size, last: j.last }
    })
  }

  add(dir: string) {
    const p = path.resolve(dir)
    if (path.parse(p).root === p) throw new Error('Choose a folder, not a whole disk.')
    for (const j of this.jobs) {
      if (low(j.f.path) === low(p)) throw new Error('That folder is already backed up.')
      if (inside(p, j.f.path)) throw new Error(`That folder is already part of the backup of “${path.basename(j.f.path)}”.`)
      if (inside(j.f.path, p)) throw new Error(`“${path.basename(j.f.path)}” inside that folder is already backed up. Stop that backup first.`)
    }
    this.begin({ path: p, target: '' })
    this.save()
  }

  /** Stops backing up a folder. Its copies stay in the drive. */
  remove(dir: string) {
    const j = this.jobs.find((x) => low(x.f.path) === low(dir))
    if (!j) return
    this.end(j)
    this.jobs = this.jobs.filter((x) => x !== j)
    this.save()
  }

  /** Looks at everything again now, without any waiting time. */
  now() {
    this.uploaded.clear()
    this.fails = 0
    this.wait = 0
    for (const j of this.jobs) { for (const k of j.todo.keys()) j.todo.set(k, 0); void this.full(j) }
    this.pump()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    for (const j of this.jobs) this.end(j)
  }

  private save() { this.o.onFolders?.(this.jobs.map((j) => ({ ...j.f }))); this.tell() }
  private tell() { if (!this.stopped) this.o.onChange?.() }

  private begin(f: BackupFolder) {
    const j: Job = { f: { ...f }, todo: new Map(), active: new Set(), failed: new Map(), online: new Set(), scanning: 0, missing: false, last: 0, changed: new Set(), watcher: null, timers: {}, gone: false }
    this.jobs.push(j)
    void this.full(j)
  }
  private end(j: Job) {
    j.gone = true
    j.watcher?.close()
    j.watcher = null
    clearTimeout(j.timers.change)
    clearTimeout(j.timers.full)
    j.todo.clear()
  }

  // ---------- Finding what has to be copied ----------
  private async full(j: Job) {
    if (j.gone) return
    clearTimeout(j.timers.full)
    j.missing = !(await fsp.stat(j.f.path).then((s) => s.isDirectory(), () => false))
    if (j.gone) return
    if (j.missing) { j.watcher?.close(); j.watcher = null }
    else {
      this.watch(j) // before looking, so nothing falls in between
      j.failed.clear()
      j.online.clear()
      await this.look(j, '')
      if (j.gone) return
    }
    clearTimeout(j.timers.full)
    j.timers.full = setTimeout(() => void this.full(j), j.missing ? this.times.missing : this.times.full)
    this.tell()
  }

  private watch(j: Job) {
    if (j.watcher) return
    try {
      const w = j.watcher = fs.watch(j.f.path, { recursive: true }, (_e, name) => {
        j.changed.add(name ? String(name) : '')
        clearTimeout(j.timers.change)
        j.timers.change = setTimeout(() => {
          const list = [...j.changed]
          j.changed.clear()
          if (list.length > 500 || list.includes('')) void this.full(j)
          else void (async () => { for (const rel of list) await this.look(j, rel) })()
        }, this.times.settle)
      })
      // For example when the disk is pulled out.
      w.on('error', () => { w.close(); if (j.watcher === w) j.watcher = null; void this.full(j) })
    } catch { /* the full look every hour still finds changes */ }
  }

  /** Checks a file, or everything in a folder, and notes what has to be copied. */
  private async look(j: Job, rel: string) {
    j.scanning++
    this.tell()
    try { await this.walk(j, rel) } finally { j.scanning-- }
    this.pump()
    this.settled(j)
    this.tell()
  }

  private async walk(j: Job, rel: string): Promise<void> {
    if (j.gone) return
    const abs = path.join(j.f.path, rel), name = path.basename(abs)
    if (rel && rel.split(path.sep).some((s) => JUNK_FOLDER.test(s))) return
    // A change inside an excluded folder is reported with its full path.
    for (let p = low(abs); p.length > low(j.f.path).length; p = path.dirname(p)) if (this.exclude.has(p)) return
    let st: fs.Stats
    try { st = await fsp.lstat(abs) }
    catch (e) {
      j.failed.delete(rel)
      j.todo.delete(rel) // deleted in the meantime: the copy stays
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') j.failed.set(rel, errorText(e))
      return
    }
    if (st.isDirectory()) {
      let names: string[]
      try { names = await fsp.readdir(abs) } catch (e) { j.failed.set(rel || name, errorText(e)); return }
      for (const n of names) await this.walk(j, path.join(rel, n))
      return
    }
    if (!st.isFile() || JUNK.test(name)) return // links are not followed: they could lead anywhere
    if (st.blocks === 0 && st.size > 4096) { j.online.add(rel); return }
    j.online.delete(rel)
    const have = this.find(j, rel)
    if (have?.kind === 'file' && have.size === st.size && have.mtime === Math.round(st.mtimeMs)) { j.failed.delete(rel); j.todo.delete(rel); return }
    if (!j.active.has(rel)) j.todo.set(rel, (this.uploaded.get(low(abs)) ?? -Infinity) + this.times.again)
  }

  // ---------- Places in the drive ----------
  private kids = new Map<string, Map<string, Entry>>()
  private kidsRev = -1
  private child(parent: string, name: string): Entry | undefined {
    const { index, rev } = this.o.drive
    if (this.kidsRev !== rev) {
      this.kidsRev = rev
      this.kids.clear()
      for (const e of index.entries.values()) {
        if (e.trashed) continue
        let m = this.kids.get(e.parent)
        if (!m) this.kids.set(e.parent, m = new Map())
        m.set(fold(e.name), e)
      }
    }
    return this.kids.get(parent)?.get(fold(name))
  }
  private alive(id: string) { const x = this.o.drive.index; return x.entries.get(id)?.kind === 'folder' && !x.isTrashed(id) }

  private find(j: Job, rel: string): Entry | undefined {
    if (!this.alive(j.f.target)) return undefined
    let at: Entry | undefined
    for (const s of rel.split(path.sep)) { at = this.child(at?.id ?? j.f.target, s); if (!at) return undefined }
    return at
  }

  private folder(parent: string, name: string): string {
    const x = this.o.drive.index, have = this.child(parent, name)
    if (have?.kind === 'folder') return have.id
    return this.o.drive.edit(() => {
      if (have) x.discard(have.id) // it used to be a file on this computer
      return x.addFolder(parent, name, true).id
    })
  }

  /** The drive folder for a file, created when needed. */
  private home(j: Job, rel: string): string {
    if (!this.alive(j.f.target)) {
      const base = this.folder(this.folder(ROOT, 'Backup'), this.o.computer), name = path.basename(j.f.path)
      const same = this.child(base, name)
      const taken = same && this.jobs.some((x) => x !== j && x.f.target === same.id)
      j.f.target = taken ? this.o.drive.edit(() => this.o.drive.index.addFolder(base, name, true).id) : this.folder(base, name)
      this.save()
    }
    let at = j.f.target
    for (const s of rel.split(path.sep).slice(0, -1)) at = this.folder(at, s)
    const old = this.child(at, path.basename(rel))
    if (old?.kind === 'folder') this.o.drive.edit(() => this.o.drive.index.trash(old.id)) // it used to be a folder here
    return at
  }

  // ---------- Copying ----------
  private settled(j: Job) { if (!j.todo.size && !j.active.size && !j.scanning && !j.missing) j.last = Date.now() }

  private pump() {
    if (this.stopped) return
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    const now = Date.now()
    let soonest = Infinity
    if (now < this.wait) soonest = this.wait
    else for (const j of this.jobs) for (const [rel, from] of j.todo) {
      if (this.jobs.reduce((n, x) => n + x.active.size, 0) >= PARALLEL) return
      if (from > now) { soonest = Math.min(soonest, from); continue }
      j.todo.delete(rel)
      j.active.add(rel)
      void this.copy(j, rel)
    }
    if (soonest < Infinity) this.timer = setTimeout(() => this.pump(), Math.max(50, soonest - now))
  }

  private async copy(j: Job, rel: string) {
    const abs = path.join(j.f.path, rel)
    try {
      await this.o.drive.backUp(abs, () => this.home(j, rel), path.basename(rel))
      this.uploaded.set(low(abs), Date.now())
      j.failed.delete(rel)
      this.fails = 0
      this.error = ''
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (this.stopped || j.gone) { /* continues at the next start */ }
      else if (code === 'ENOENT') { /* deleted meanwhile */ }
      else if (e instanceof FileChangedError) j.todo.set(rel, Date.now() + this.times.settle * 5)
      else if (typeof code === 'string' || (e as Error)?.message === 'Cancelled') j.failed.set(rel, errorText(e)) // tried again at the next full look
      else {
        this.error = (this.o.explain ?? errorText)(e)
        j.todo.set(rel, 0)
        this.wait = Date.now() + Math.min(this.times.retry * 2 ** this.fails++, 5 * 60_000)
      }
    }
    j.active.delete(rel)
    if (this.stopped) return
    this.pump()
    this.settled(j)
    this.tell()
  }
}
