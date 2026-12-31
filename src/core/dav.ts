// The helper behind the drive letter. rclone turns this into a Windows drive.
// It listens only on this laptop, and only answers requests that carry a secret made up at every start.
import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { DamagedDataError } from './crypto.ts'
import type { Drive } from './drive.ts'
import { ROOT, exactName, fold, freeName, type Entry } from './index.ts'

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`)
const url = (parts: string[], folder: boolean) => '/' + parts.map(encodeURIComponent).join('/') + (folder && parts.length ? '/' : '')

/** How long after deleting files a deleted folder still takes them along into the recycle bin. */
const SAME_DELETE = 10 * 60_000

export class DriveServer {
  readonly token = crypto.randomBytes(32).toString('hex')
  private drive: Drive
  private server: http.Server
  private uploads = new Set<AbortController>()

  constructor(drive: Drive) {
    this.drive = drive
    this.server = http.createServer((q, a) => { void this.handle(q, a) })
    this.server.requestTimeout = 0 // a large upload over a slow line can take hours
  }

  async listen(): Promise<number> {
    await new Promise<void>((ok, no) => { this.server.once('error', no); this.server.listen(0, '127.0.0.1', ok) })
    return (this.server.address() as AddressInfo).port
  }

  async close() {
    for (const u of this.uploads) u.abort(new Error('The drive was closed.'))
    const done = new Promise((r) => this.server.close(r))
    this.server.closeAllConnections()
    await done
  }

  // ---------- Paths ----------
  private tree = new Map<string, Map<string, { name: string; e: Entry }>>()
  private treeRev = -1

  /** A folder's contents by lower-case name. Windows needs every name to be unique. */
  private folder(id: string) {
    if (this.treeRev !== this.drive.rev) {
      this.treeRev = this.drive.rev
      this.tree.clear()
      const all = [...this.drive.index.entries.values()].filter((e) => !e.trashed).sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1))
      for (const e of all) {
        let kids = this.tree.get(e.parent)
        if (!kids) this.tree.set(e.parent, kids = new Map())
        const name = freeName(e.name, (n) => kids.has(fold(n)))
        kids.set(fold(name), { name, e })
      }
    }
    return this.tree.get(id) ?? new Map<string, { name: string; e: Entry }>()
  }

  private split(raw: string): string[] {
    try { return new URL(raw, 'http://drive').pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s)) }
    catch { throw new HttpError(400, 'Bad path') }
  }

  /** null when it does not exist; ROOT for the top. */
  private find(parts: string[]): Entry | typeof ROOT | null {
    let at: Entry | typeof ROOT = ROOT
    for (const p of parts) {
      if (at !== ROOT && at.kind !== 'folder') return null
      const next = this.folder(at === ROOT ? ROOT : at.id).get(fold(p))
      if (!next) return null
      at = next.e
    }
    return at
  }

  private need(parts: string[]): Entry {
    const e = this.find(parts)
    if (e === ROOT) throw new HttpError(403, 'The top folder cannot be changed')
    if (!e) throw new HttpError(404, 'Not found')
    return e
  }

  /** The folder a new item goes into, and its checked name. */
  private spot(parts: string[]): { parent: string; name: string } {
    if (!parts.length) throw new HttpError(403, 'The top folder cannot be changed')
    const p = this.find(parts.slice(0, -1))
    if (!p || (p !== ROOT && p.kind !== 'folder')) throw new HttpError(409, 'The folder does not exist')
    try { return { parent: p === ROOT ? ROOT : p.id, name: exactName(parts.at(-1)!) } }
    catch (e) { throw new HttpError(400, (e as Error).message) }
  }

  // ---------- Requests ----------
  private allowed(q: http.IncomingMessage) {
    const given = Buffer.from(q.headers.authorization ?? ''), right = Buffer.from('Bearer ' + this.token)
    return given.length === right.length && crypto.timingSafeEqual(given, right)
  }

  private async handle(q: http.IncomingMessage, a: http.ServerResponse) {
    try {
      if (!this.allowed(q)) throw new HttpError(401, 'Not allowed')
      const parts = this.split(q.url ?? '/')
      switch (q.method) {
        case 'OPTIONS': a.writeHead(200, { DAV: '1', Allow: 'OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, MOVE, DELETE' }); break
        case 'PROPFIND': this.propfind(q, a, parts); break
        case 'GET': case 'HEAD': await this.get(q, a, parts); break
        case 'PUT': await this.put(q, a, parts); break
        case 'MKCOL': {
          if (this.find(parts)) throw new HttpError(405, 'It already exists')
          const { parent, name } = this.spot(parts)
          this.drive.edit(() => this.drive.index.addFolder(parent, name, true))
          a.writeHead(201)
          break
        }
        case 'MOVE': {
          const e = this.need(parts), { parent, name } = this.spot(this.split(String(q.headers.destination ?? '')))
          this.drive.edit(() => this.drive.index.place(e.id, parent, name))
          a.writeHead(201)
          break
        }
        case 'DELETE': {
          const e = this.need(parts)
          this.drive.edit(() => (e.kind === 'folder' ? this.drive.index.trashFolder(e.id, Date.now() - SAME_DELETE) : this.drive.index.discard(e.id)))
          a.writeHead(204)
          break
        }
        default: throw new HttpError(405, 'Not supported')
      }
      a.end()
    } catch (e) {
      // 5xx makes rclone try again later; damaged data will not get better by asking again.
      const status = e instanceof HttpError ? e.status : e instanceof DamagedDataError ? 422 : 503
      if (a.headersSent) return a.destroy()
      a.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...(q.complete ? {} : { Connection: 'close' }) })
      a.end(e instanceof Error ? e.message : 'Error')
    }
  }

  private propfind(q: http.IncomingMessage, a: http.ServerResponse, parts: string[]) {
    q.resume()
    const e = this.find(parts)
    if (!e) throw new HttpError(404, 'Not found')
    const folder = e === ROOT || e.kind === 'folder'
    const describe = (p: string[], x: Entry | typeof ROOT) => {
      const dir = x === ROOT || x.kind === 'folder'
      const props = (dir ? '<D:resourcetype><D:collection/></D:resourcetype>' : `<D:resourcetype/><D:getcontentlength>${x.size}</D:getcontentlength><D:getetag>"${x.id}"</D:getetag>`)
        + (x === ROOT ? `<D:quota-used-bytes>${this.drive.index.stats().bytes}</D:quota-used-bytes>` : `<D:getlastmodified>${new Date(x.mtime).toUTCString()}</D:getlastmodified>`)
      return `<D:response><D:href>${xml(url(p, dir))}</D:href><D:propstat><D:prop><D:displayname>${xml(p.at(-1) ?? '')}</D:displayname>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
    }
    let body = describe(parts, e)
    if (folder && q.headers.depth !== '0') for (const { name, e: kid } of this.folder(e === ROOT ? ROOT : e.id).values()) body += describe([...parts, name], kid)
    a.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
    a.write(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`)
  }

  private async get(q: http.IncomingMessage, a: http.ServerResponse, parts: string[]) {
    const e = this.need(parts)
    if (e.kind === 'folder') throw new HttpError(405, 'That is a folder')
    let start = 0, end = e.size, status = 200
    const r = /^bytes=(\d*)-(\d*)$/.exec(q.headers.range ?? '')
    if (r && (r[1] || r[2]) && e.size > 0) {
      if (r[1]) { start = Number(r[1]); if (r[2]) end = Math.min(e.size, Number(r[2]) + 1) } else start = Math.max(0, e.size - Number(r[2]))
      if (start >= end) { a.writeHead(416, { 'Content-Range': `bytes */${e.size}` }); return }
      status = 206
    }
    const head: http.OutgoingHttpHeaders = {
      'Content-Type': 'application/octet-stream', 'Content-Length': end - start, 'Accept-Ranges': 'bytes', 'Last-Modified': new Date(e.mtime).toUTCString(), ETag: `"${e.id}"`,
      ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end - 1}/${e.size}` } : {}),
    }
    if (q.method === 'HEAD' || start === end) { a.writeHead(status, head); return }
    for await (const b of this.drive.read(e, start, end)) {
      if (a.destroyed) return
      if (!a.headersSent) a.writeHead(status, head) // only now: an unreadable file should give a proper error
      if (!a.write(b)) await new Promise<void>((ok) => { const go = () => { a.off('drain', go); a.off('close', go); ok() }; a.on('drain', go); a.on('close', go) })
    }
  }

  private async put(q: http.IncomingMessage, a: http.ServerResponse, parts: string[]) {
    const { parent, name } = this.spot(parts)
    const old = this.find(parts)
    if (old && (old === ROOT || old.kind === 'folder')) throw new HttpError(405, 'A folder has that name')
    const size = Number(q.headers['content-length'] ?? NaN)
    if (!Number.isSafeInteger(size)) throw new HttpError(411, 'The size is needed')
    const seconds = Number(q.headers['x-oc-mtime'])
    const mtime = seconds > 0 ? Math.round(seconds * 1000) : Date.now()
    const abort = new AbortController()
    const gone = () => { if (!q.complete) abort.abort(new Error('Windows stopped the copy.')) }
    q.once('close', gone)
    this.uploads.add(abort)
    try {
      const e = await this.drive.receive(parent, name, size, mtime, q, abort)
      a.writeHead(old ? 204 : 201, { 'X-OC-Mtime': 'accepted', ETag: `"${e.id}"` })
    } finally { this.uploads.delete(abort); q.off('close', gone) }
  }
}
