// The list of files and folders. Telegram only ever sees it encrypted.
import crypto from 'node:crypto'

export const ROOT = 'root'

export interface Part { msg: number; size: number }
export interface Entry {
  id: string
  parent: string
  name: string
  kind: 'folder' | 'file'
  size: number
  mtime: number
  created: number
  updated: number
  /** When it was moved to the recycle bin. */
  trashed?: number
  key?: string
  parts?: Part[]
}
export interface IndexData {
  version: 1
  entries: Entry[]
  /** Ids deleted for good, so an older copy of the list cannot bring them back. */
  deleted: Record<string, number>
  /** Telegram messages still waiting to be deleted. */
  garbage: number[]
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** Two names that Windows treats as the same give the same result. */
export const fold = (name: string) => name.normalize('NFC').toLocaleLowerCase()

/** For names that a program already uses on the drive. They must be kept exactly, or the program loses its file. */
export function exactName(name: string): string {
  // eslint-disable-next-line no-control-regex
  if (!name || name === '.' || name === '..' || name.length > 255 || /[\\/\u0000-\u001f]/.test(name)) throw new Error('That name cannot be used.')
  return name
}

/** Lock files that Office programs create next to an open document. */
const isLockFile = (name: string) => /^~\$|^\.~lock\..*#$/.test(name)

/** For names that a person types. */
export function checkName(raw: string): string {
  const name = raw.normalize('NFC').trim()
  if (!name) throw new Error('Type a name.')
  if (name.length > 255) throw new Error('That name is too long.')
  // eslint-disable-next-line no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) throw new Error('A name cannot contain \\ / : * ? " < > |')
  if (/\.$/.test(name) || RESERVED.test(name)) throw new Error('Windows does not allow that name.')
  return name
}

/** Makes any name safe to write to a Windows disk. */
export function safeName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let s = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '')
  if (s.length > 255) { // shorten the name, but keep the ending that says what kind of file it is
    const ext = /\.[^.]{1,20}$/.exec(s)?.[0] ?? ''
    s = s.slice(0, 255 - ext.length).trimEnd() + ext
  }
  return !s ? 'file' : RESERVED.test(s) ? '_' + s : s
}

/** "photo.jpg" -> "photo (2).jpg" until it is free. */
export function freeName(name: string, taken: (n: string) => boolean): string {
  if (!taken(name)) return name
  const dot = name.lastIndexOf('.')
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let i = 2; ; i++) if (!taken(`${base} (${i})${ext}`)) return `${base} (${i})${ext}`
}

export class FileIndex {
  entries = new Map<string, Entry>()
  deleted: Record<string, number> = {}
  garbage = new Set<number>()

  static from(data: IndexData): FileIndex {
    if (data?.version !== 1 || !Array.isArray(data.entries)) throw new Error('This file list was made by a newer version of the app.')
    const x = new FileIndex()
    for (const e of data.entries) x.entries.set(e.id, { ...e })
    x.deleted = { ...data.deleted }
    x.garbage = new Set(data.garbage)
    x.repair()
    return x
  }

  toJSON(): IndexData {
    return { version: 1, entries: [...this.entries.values()], deleted: this.deleted, garbage: [...this.garbage] }
  }

  get(id: string): Entry {
    const e = this.entries.get(id)
    if (!e) throw new Error('That item no longer exists.')
    return e
  }

  /** True when the item, or a folder around it, is in the recycle bin. */
  isTrashed(id: string): boolean {
    for (let e = this.entries.get(id); e; e = this.entries.get(e.parent)) if (e.trashed) return true
    return false
  }

  children(parent: string): Entry[] {
    return [...this.entries.values()].filter((e) => e.parent === parent && !e.trashed)
  }

  /** Folders from the top down to `id`. */
  path(id: string): Entry[] {
    const out: Entry[] = []
    for (let e = this.entries.get(id); e; e = this.entries.get(e.parent)) out.unshift(e)
    return out
  }

  /** The item and everything inside it. */
  subtree(id: string): Entry[] {
    const kids = new Map<string, Entry[]>()
    for (const e of this.entries.values()) kids.set(e.parent, [...(kids.get(e.parent) ?? []), e])
    const out: Entry[] = [this.get(id)]
    for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i].id) ?? []))
    return out
  }

  search(text: string): Entry[] {
    const q = text.trim().toLocaleLowerCase()
    return q ? [...this.entries.values()].filter((e) => e.name.toLocaleLowerCase().includes(q) && !this.isTrashed(e.id)) : []
  }

  bin(): Entry[] {
    return [...this.entries.values()].filter((e) => e.trashed && !this.isTrashed(e.parent))
  }

  private needFolder(id: string) {
    if (id === ROOT) return
    if (this.get(id).kind !== 'folder' || this.isTrashed(id)) throw new Error('That folder no longer exists.')
  }

  private nameIn(parent: string, name: string, self?: string): string {
    const used = new Set(this.children(parent).filter((e) => e.id !== self).map((e) => fold(e.name)))
    return freeName(name, (n) => used.has(fold(n)))
  }

  private add(e: Pick<Entry, 'parent' | 'name' | 'kind'> & Partial<Entry>, exact: boolean): Entry {
    this.needFolder(e.parent)
    const now = Date.now()
    const entry: Entry = { size: 0, mtime: now, ...e, id: crypto.randomUUID(), created: now, updated: now, name: this.nameIn(e.parent, exact ? exactName(e.name) : checkName(e.name)) }
    this.entries.set(entry.id, entry)
    return entry
  }

  /** `exact` keeps the name as it is, see exactName. */
  addFolder(parent: string, name: string, exact = false) { return this.add({ parent, name, kind: 'folder' }, exact) }

  addFile(parent: string, name: string, f: { size: number; mtime: number; key: string; parts: Part[] }, exact = false) {
    // The folder may have been deleted during a long upload: keep the file at the top instead of losing it.
    const home = parent === ROOT || (this.entries.has(parent) && !this.isTrashed(parent)) ? parent : ROOT
    return this.add({ parent: home, name, kind: 'file', ...f }, exact)
  }

  // Always newer than the version it replaces, even if the clock went backwards.
  private touch(e: Entry) { e.updated = Math.max(Date.now(), e.updated + 1) }

  rename(id: string, name: string) {
    const e = this.get(id)
    e.name = this.nameIn(e.parent, checkName(name), id)
    this.touch(e)
  }

  move(id: string, parent: string) {
    const e = this.get(id)
    this.needFolder(parent)
    if (e.parent === parent) return
    if (this.path(parent).some((x) => x.id === id)) throw new Error('A folder cannot be moved into itself.')
    e.name = this.nameIn(parent, e.name)
    e.parent = parent
    this.touch(e)
  }

  trash(id: string) {
    const e = this.get(id)
    e.trashed = Date.now()
    this.touch(e)
  }

  restore(id: string) {
    const e = this.get(id)
    if (e.parent !== ROOT && (!this.entries.has(e.parent) || this.isTrashed(e.parent))) e.parent = ROOT
    e.name = this.nameIn(e.parent, e.name, id)
    delete e.trashed
    this.touch(e)
  }

  /**
   * Windows deletes a folder by deleting everything inside it first. Put those pieces back inside,
   * so the recycle bin holds one folder that can be restored whole.
   */
  trashFolder(id: string, since: number) {
    for (const e of this.entries.values()) if (e.parent === id && e.trashed && e.trashed >= since) { delete e.trashed; this.touch(e) }
    this.trash(id)
  }

  /** Renames and moves in one step, replacing (into the recycle bin) whatever has that name. */
  place(id: string, parent: string, name: string) {
    this.needFolder(parent)
    const e = this.get(id), clean = exactName(name)
    if (this.path(parent).some((x) => x.id === id)) throw new Error('A folder cannot be moved into itself.')
    for (const x of this.children(parent)) if (x.id !== id && fold(x.name) === fold(clean)) this.discard(x.id)
    e.parent = parent
    e.name = clean
    this.touch(e)
  }

  /** To the recycle bin, except placeholders that only programs care about. */
  discard(id: string) {
    this.trash(id)
    const e = this.get(id)
    if (e.kind === 'file' && (e.size === 0 || isLockFile(e.name))) this.purge(id)
  }

  /** Deletes for good. Only works on things already in the recycle bin. */
  purge(id: string) {
    if (!this.isTrashed(id)) throw new Error('Move it to the recycle bin first.')
    for (const e of this.subtree(id)) {
      for (const p of e.parts ?? []) this.garbage.add(p.msg)
      this.deleted[e.id] = Date.now()
      this.entries.delete(e.id)
    }
  }

  stats() {
    let files = 0, bytes = 0
    for (const e of this.entries.values()) if (e.kind === 'file') { files++; bytes += e.size }
    return { files, bytes }
  }

  /** Combines two versions of the list: the newest change to each item wins, and nothing is dropped. */
  merge(other: FileIndex) {
    for (const [id, at] of Object.entries(other.deleted)) this.deleted[id] = Math.max(at, this.deleted[id] ?? 0)
    for (const e of other.entries.values()) {
      const mine = this.entries.get(e.id)
      if (!mine || e.updated > mine.updated) this.entries.set(e.id, { ...e })
    }
    for (const id of Object.keys(this.deleted)) {
      for (const p of this.entries.get(id)?.parts ?? []) this.garbage.add(p.msg)
      this.entries.delete(id)
    }
    for (const g of other.garbage) this.garbage.add(g)
    this.repair()
  }

  /** Items whose folder is gone, or folders that ended up inside each other, return to the top level. */
  private repair() {
    for (const e of this.entries.values()) {
      const seen = new Set([e.id])
      for (let p = e.parent; p !== ROOT; p = this.entries.get(p)!.parent) {
        if (seen.has(p) || this.entries.get(p)?.kind !== 'folder') { if (seen.has(p) ? p === e.id : p === e.parent) e.parent = ROOT; break }
        seen.add(p)
      }
    }
    // A message still used by a file must never be deleted.
    if (this.garbage.size) for (const e of this.entries.values()) for (const p of e.parts ?? []) this.garbage.delete(p.msg)
  }
}
