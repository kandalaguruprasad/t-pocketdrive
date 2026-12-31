// Moves the app from "no key yet" to "drive open", and answers everything the window asks.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'
import { app, dialog, nativeImage, shell, type BrowserWindow } from 'electron'
import { Backup, inside } from '../core/backup.ts'
import { FolderBackend, GatedBackend, type Backend } from '../core/backend.ts'
import { WrongPasswordError } from '../core/crypto.ts'
import { Drive, ROOT, errorText } from '../core/drive.ts'
import type { Entry } from '../core/index.ts'
import { Mount, hasWinFsp, unsent } from '../core/mount.ts'
import { TelegramAccount, telegramErrorText } from '../core/telegram.ts'
import type { Api, AppState, FolderChoice, Item, LetterState, View } from '../shared.ts'
import type { Settings } from './settings.ts'

export const explain = (e: unknown) => telegramErrorText(e) ?? errorText(e)

/** Pictures the window can open itself. */
const DECODES = /\.(jpe?g|jfif|png|gif|webp|avif|bmp)$/i
const PHOTO = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|heic|heif|tiff?)$/i
const VIDEO = /\.(mp4|m4v|mov|mkv|avi|webm|wmv|3gp)$/i

export class Controller implements Api {
  drive: Drive | null = null
  private state: AppState
  private account: TelegramAccount | null = null
  private login: AbortController | null = null
  private answerPassword: ((p: string) => void) | null = null
  /** Goes up with every start or stop, so late answers from an older attempt are ignored. */
  private run = 0
  private dir: string
  private settings: Settings
  private window: () => BrowserWindow | null
  private push: (s: AppState) => void
  private timer: NodeJS.Timeout | null = null

  constructor(o: { dir: string; settings: Settings; demo: boolean; letter: boolean; window: () => BrowserWindow | null; push: (s: AppState) => void }) {
    this.dir = o.dir
    this.settings = o.settings
    this.window = o.window
    this.push = o.push
    this.state = { phase: 'starting', demo: o.demo, online: true, message: '', qr: '', wrongPassword: false, account: '', transfers: [], work: { active: 0, failed: 0, all: 0 }, sync: { unsaved: false, error: '' }, stats: { files: 0, bytes: 0 }, letter: { enabled: o.letter, status: 'off', letter: '', waiting: 0, error: '', needs: '' }, backup: { folders: [], error: '' }, rev: 0 }
  }

  private set(s: Partial<AppState>) { Object.assign(this.state, s); this.notify() }
  private notify() { this.timer ??= setTimeout(() => { this.timer = null; this.push(this.snapshot()) }, 80) }
  private snapshot(): AppState {
    const d = this.drive, all = d?.transfers ?? []
    const order = { running: 0, failed: 1, queued: 2, cancelled: 3, done: 4 }
    const count = (...s: string[]) => all.filter((t) => s.includes(t.status)).length
    const work = { active: count('running', 'queued'), failed: count('failed'), all: all.length }
    return { ...this.state, work, backup: { folders: this.backup?.status ?? [], error: this.backup?.error ?? '' }, rev: d?.rev ?? 0, letter: { ...this.state.letter, waiting: this.mount?.waiting ?? this.left }, transfers: [...all].sort((a, b) => order[a.status] - order[b.status]).slice(0, 100), sync: { unsaved: !!d?.unsaved, error: d?.syncError ?? '' }, stats: d?.index.stats() ?? { files: 0, bytes: 0 } }
  }
  async getState() { return this.snapshot() }

  // ---------- Starting up ----------
  async start(): Promise<void> {
    const run = ++this.run
    try {
      const s = this.settings.secrets
      if (this.state.demo) {
        const backend = new FolderBackend(process.env.MCD_CLOUD || path.join(this.dir, 'pretend-telegram'), 15)
        // For tests: pretends that Telegram cannot be reached for a while.
        if (process.env.MCD_OFFLINE && await this.openSaved(run, backend, 'demo', () => new Promise((r) => setTimeout(r, Number(process.env.MCD_OFFLINE), true)))) return
        return await this.openStorage(run, backend, 'demo')
      }
      if (!s.apiId || !s.apiHash) return this.set({ phase: 'key', message: '' })
      this.set({ phase: 'connecting', message: 'Connecting to Telegram…', qr: '', wrongPassword: false })
      const acc = this.account = new TelegramAccount(s.apiId, s.apiHash, {
        onConnection: (online) => { if (this.run === run) this.set({ online }) },
        onWait: (sec) => { if (this.run === run) this.set({ message: `Telegram asked the app to pause for ${sec} seconds…` }) },
      })
      if (s.session && s.channel) {
        const { session, channel } = s
        const opened = await this.openSaved(run, acc.backend(channel), String(channel.id), async () => {
          if (!(await acc.resume(session))) return false
          this.set({ account: await acc.name() })
          return (await acc.storage(channel)).ref.id === channel.id
        })
        if (opened || run !== this.run) return
      }
      if (s.session && !(await acc.resume(s.session))) {
        if (run !== this.run) return
        this.settings.save({ session: undefined })
        await acc.close()
        return await this.start()
      }
      if (run !== this.run) return
      if (!s.session) {
        this.login = new AbortController()
        const session = await acc.login({
          signal: this.login.signal,
          onQr: (url) => {
            QRCode.toDataURL(url, { margin: 1, width: 440 }).then((qr) => { if (run === this.run && this.state.phase !== 'telegram-password') this.set({ phase: 'login', qr }) }).catch(() => {})
          },
          onScanned: () => this.set({ phase: 'connecting', message: 'Signing in…' }),
          password: () => new Promise((ok) => { this.answerPassword = ok; this.set({ phase: 'telegram-password' }) }),
          wrongPassword: () => this.set({ wrongPassword: true }),
        })
        if (run !== this.run) return
        this.settings.save({ session })
      }
      this.set({ phase: 'connecting', message: 'Opening your storage…', qr: '', account: await acc.name() })
      const { ref, backend } = await acc.storage(s.channel)
      if (run !== this.run) return
      this.settings.save({ channel: ref })
      await this.openStorage(run, backend, String(ref.id))
    } catch (e) {
      if (run !== this.run) return
      this.set({ phase: 'problem', message: explain(e), qr: '' })
      // Nobody may be looking: the app runs in the background. Keep trying.
      if (this.settings.secrets.session) setTimeout(() => { if (run === this.run && this.state.phase === 'problem') void this.retry() }, 60_000)
    }
  }

  private closeGate: (() => void) | null = null
  /**
   * Opens the drive at once from the copy on this laptop, and checks the login in the background. Anything
   * that needs Telegram waits for that check. Returns false when this is not possible.
   */
  private async openSaved(run: number, backend: Backend, id: string, check: () => Promise<boolean>): Promise<boolean> {
    const saved = this.settings.secrets.master, file = path.join(this.dir, `files-${id}.bin`)
    if (this.careful) { this.careful = false; return false }
    if (!saved || !fs.existsSync(file)) return false
    const gate = new GatedBackend(backend)
    const drive: Drive = new Drive({ backend: gate, file, onChange: () => this.notify(), onStored: (e, f) => void this.picture(drive, e, f) })
    try { await drive.openLocal(Buffer.from(saved, 'base64')) } catch { gate.fail(new Error('Closed')); await drive.close().catch(() => {}); return false }
    if (run !== this.run) { gate.fail(new Error('Closed')); return true }
    this.drive = drive
    this.closeGate = () => gate.fail(new Error('Telegram could not be reached.'))
    this.ready()
    void (async () => {
      while (run === this.run) {
        try {
          if (await check()) return gate.open()
          if (run !== this.run) return
          // Signed out, or the channel is gone: start again the careful way, which explains what happened.
          await this.stop()
          this.careful = true
          return void this.start()
        } catch (e) { console.warn('check:', explain(e)); await new Promise((r) => setTimeout(r, 20_000)) }
      }
    })()
    return true
  }
  /** The drive is open: start everything that works by itself. */
  private ready() {
    this.set({ phase: 'ready', message: '' })
    this.keepLetter()
    const drive = this.drive!
    drive.watchOthers(Number(process.env.MCD_POLL) || 45_000)
    this.startBackup()
  }
  /** Skip opening from the laptop copy once. */
  private careful = false

  private async openStorage(run: number, backend: Backend, id: string) {
    const drive: Drive = new Drive({ backend, file: path.join(this.dir, `files-${id}.bin`), onChange: () => this.notify(), onStored: (e, f) => void this.picture(drive, e, f) })
    const found = await drive.inspect()
    if (run !== this.run) return
    this.drive = drive
    const saved = this.settings.secrets.master
    if (found === 'locked' && saved) {
      try { await drive.unlockWith(Buffer.from(saved, 'base64')); this.ready(); return }
      catch { this.settings.save({ master: undefined }) }
    }
    this.set({ phase: found === 'new' ? 'create' : 'locked', message: '' })
  }

  /** Stops everything. Unsaved changes go to Telegram if possible and are always kept on this laptop. */
  async stop(): Promise<void> {
    this.run++
    this.login?.abort(new Error('Stopped'))
    this.login = null
    this.answerPassword = null
    if (this.again) clearTimeout(this.again)
    this.stopBackup()
    await this.stopLetter() // while the drive is still open, so nothing is cut off
    const { drive, account } = this
    this.drive = null
    this.account = null
    this.closeGate?.()
    this.closeGate = null
    // Offline, saving to Telegram would wait forever. The laptop copy is written first, so nothing is lost.
    await Promise.race([drive?.close().catch((e) => console.warn('close:', explain(e))), new Promise((r) => setTimeout(r, 15_000))])
    await account?.close().catch(() => {})
  }

  private need(): Drive {
    if (!this.drive || this.state.phase !== 'ready') throw new Error('Your drive is not open.')
    return this.drive
  }

  // ---------- Setup and sign-in ----------
  async saveKey(apiId: string, apiHash: string) {
    const id = Number(apiId.trim()), hash = apiHash.trim().toLowerCase()
    if (!Number.isInteger(id) || id <= 0 || id > 2 ** 31) throw new Error('The api_id is a number, like 1234567.')
    if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error('The api_hash has exactly 32 characters: digits and the letters a to f.')
    this.settings.save({ apiId: id, apiHash: hash })
    void this.start()
  }
  async telegramPassword(p: string) {
    this.set({ phase: 'connecting', message: 'Signing in…', wrongPassword: false })
    this.answerPassword?.(p)
    this.answerPassword = null
  }
  async createDrive(password: string, stay: boolean) { this.opened(await this.drive!.create(password), stay) }
  async unlock(password: string, stay: boolean) {
    try { this.opened(await this.drive!.unlock(password), stay) }
    catch (e) { throw e instanceof WrongPasswordError ? new Error('That password is not right. Try again.') : e }
  }
  private opened(master: Buffer, stay: boolean) {
    this.settings.save({ master: stay ? master.toString('base64') : undefined })
    this.ready()
  }
  async retry() { await this.stop(); void this.start() }
  async lock() { this.set({ phase: 'connecting', message: 'Saving and locking…' }); this.settings.save({ master: undefined }); await this.retry() }
  async signOut() {
    await this.mount?.refresh()
    if (this.mount?.waiting) throw new Error('Not signed out: files you saved to the drive letter are still being uploaded.')
    this.set({ phase: 'connecting', message: 'Saving and signing out…' })
    this.stopBackup()
    await this.stopLetter()
    const { drive, account } = this
    try { if (drive?.unsaved) await drive.sync() }
    catch (e) { this.set({ phase: 'ready' }); this.keepLetter(); this.startBackup(); throw new Error(`Not signed out: your latest changes could not be saved to Telegram. ${explain(e)}`) }
    await drive?.close().catch(() => {})
    await account?.logOut().catch(() => {})
    this.settings.save({ session: undefined, channel: undefined, master: undefined, backup: undefined })
    this.set({ account: '' })
    await this.retry()
  }
  async changeKey() {
    await this.stop()
    this.settings.save({ apiId: undefined, apiHash: undefined, session: undefined })
    void this.start()
  }
  async openKeyPage() { await shell.openExternal('https://my.telegram.org/apps') }

  // ---------- Drive letter ----------
  private mount: Mount | null = null
  private setLetter(s: Partial<LetterState>) { this.set({ letter: { ...this.state.letter, ...s } }) }
  /** Files from an earlier time that were never uploaded, while the drive letter is off. */
  private left = 0
  private get cache() { return path.join(this.dir, 'drive-cache') }
  private async countLeft() { this.left = await unsent(this.cache).catch(() => 0); this.notify() }
  private again: NodeJS.Timeout | null = null
  /** The drive letter is always there while the drive is open. When it fails, this brings it back. */
  private keepLetter(delay = 0) {
    if (this.again) clearTimeout(this.again)
    if (!this.state.letter.enabled) return
    this.again = setTimeout(() => { if (this.state.phase === 'ready' && !this.mount) void this.letterOn() }, delay)
  }
  get waiting() { return this.mount?.waiting ?? 0 }

  async letterOn(): Promise<void> {
    const drive = this.need()
    if (this.mount || this.state.letter.status !== 'off') return
    this.setLetter({ status: 'starting', error: '', needs: '' })
    try {
      const rclone = process.env.MCD_RCLONE ? JSON.parse(process.env.MCD_RCLONE) as string[] : [path.join(app.getAppPath(), 'vendor', 'rclone.exe')]
      const needs = !fs.existsSync(rclone[0]) ? 'rclone' : !process.env.MCD_RCLONE && !(await hasWinFsp()) ? 'winfsp' : ''
      if (needs) { this.setLetter({ status: 'off', needs }); return this.keepLetter(20_000) } // notices by itself when it was installed
      if (this.drive !== drive) return this.setLetter({ status: 'off' }) // locked in the meantime
      const m: Mount = this.mount = new Mount({
        drive, rclone, cache: this.cache, label: this.state.demo ? 'Practice' : undefined, onChange: () => this.notify(),
        onLost: (why) => { if (this.mount === m) { this.mount = null; this.setLetter({ status: 'off', error: why }); void this.countLeft(); this.keepLetter(3000) } },
      })
      await m.start()
      if (this.mount === m) this.setLetter({ letter: m.letter, status: 'on' })
    } catch (e) {
      const wanted = !!this.mount // otherwise it was stopped on purpose
      await this.mount?.stop()
      this.mount = null
      this.setLetter({ status: 'off', error: wanted ? explain(e) : '' })
      void this.countLeft()
      if (wanted) this.keepLetter(15_000)
    }
  }
  private async stopLetter() {
    const m = this.mount
    if (!m) return
    this.setLetter({ status: 'stopping' })
    await m.stop()
    if (this.mount === m) this.mount = null
    this.setLetter({ status: 'off', error: '' })
    await this.countLeft()
  }
  async openLetter() { if (this.mount && this.state.letter.status === 'on') { const e = await shell.openPath(this.mount.letter + '\\'); if (e) throw new Error(e) } }
  async openWinFspPage() { await shell.openExternal('https://winfsp.dev/rel/') }

  // ---------- Folder backup ----------
  private backup: Backup | null = null
  private startBackup() {
    this.stopBackup()
    const drive = this.need(), vault = drive.vault!.id, saved = this.settings.secrets.backup
    this.backup = new Backup({
      drive, computer: os.hostname() || 'My computer', folders: saved?.vault === vault ? saved.folders : [],
      // AppData holds the data of programs, this app's own cache included. Copying that would never end.
      exclude: [this.dir, path.dirname(app.getPath('appData'))],
      onChange: () => this.notify(), explain, onFolders: (folders) => this.settings.save({ backup: { vault, folders } }),
      ...(process.env.MCD_POLL ? { times: { settle: 300, again: 0 } } : {}),
    })
    this.notify()
  }
  private stopBackup() { this.backup?.stop(); this.backup = null }
  async addBackup() {
    this.need()
    const r = await dialog.showOpenDialog(this.window()!, { title: 'Choose a folder to back up', buttonLabel: 'Back up', defaultPath: app.getPath('documents'), properties: ['openDirectory'] })
    if (r.canceled) return
    const p = r.filePaths[0]
    if (this.mount?.letter && p.toUpperCase().startsWith(this.mount.letter)) throw new Error('That folder is already in your drive. Choose one on this computer.')
    if (inside(p, this.dir)) throw new Error('This folder belongs to the app itself and cannot be backed up.')
    this.backup!.add(p)
  }
  async removeBackup(p: string) { this.need(); this.backup!.remove(p) }
  async backUpNow() { this.need(); this.backup!.now() }

  // ---------- Small pictures ----------
  /** Windows can make a small picture straight from the original, also for videos. */
  private async picture(drive: Drive, e: Entry, file: string) {
    if (!PHOTO.test(e.name) && !VIDEO.test(e.name)) return
    try {
      const img = await nativeImage.createThumbnailFromPath(file, { width: 320, height: 320 })
      if (!img.isEmpty()) await drive.saveThumb(e.id, /\.jpe?g$/i.test(e.name) || VIDEO.test(e.name) ? img.toJPEG(82) : img.toPNG())
    } catch { /* made later, from the drive */ }
  }
  async thumb(id: string) {
    const d = this.need(), e = d.index.get(id), small = await d.thumb(id)
    if (small) return { small }
    // Whole photos are downloaded for this only when they are on screen and not huge.
    return DECODES.test(e.name) && e.size > 0 && e.size <= 30e6 ? { raw: await d.content(id) } : {}
  }
  async saveThumb(id: string, small: Uint8Array) { if (small instanceof Uint8Array) await this.need().saveThumb(id, small) }

  // ---------- Files ----------
  async list(view: View) {
    const x = this.need().index
    const where = (e: Entry) => x.path(e.parent).map((p) => p.name).join(' › ')
    const item = (e: Entry): Item => ({ id: e.id, parent: e.parent, name: e.name, kind: e.kind, size: e.kind === 'folder' ? 0 : e.size, pic: e.kind === 'file' && (PHOTO.test(e.name) || VIDEO.test(e.name)), mtime: e.mtime, trashed: e.trashed, where: view.kind === 'folder' ? '' : where(e) })
    if (view.kind === 'bin') return { items: x.bin().map(item), path: [] }
    if (view.kind === 'search') return { items: x.search(view.text).slice(0, 500).map(item), path: [] }
    if (view.id !== ROOT && (!x.entries.has(view.id) || x.isTrashed(view.id))) return { items: [], path: [], missing: true }
    return { items: x.children(view.id).map(item), path: x.path(view.id).map((e) => ({ id: e.id, name: e.name })) }
  }
  /** Every folder the given items could move to. */
  async folders(moving: string[]) {
    const x = this.need().index
    const out: FolderChoice[] = [{ id: ROOT, name: 'My files', depth: 0 }]
    const walk = (parent: string, depth: number) => {
      for (const f of x.children(parent).filter((e) => e.kind === 'folder' && !moving.includes(e.id)).sort((a, b) => a.name.localeCompare(b.name))) {
        out.push({ id: f.id, name: f.name, depth })
        walk(f.id, depth + 1)
      }
    }
    walk(ROOT, 1)
    return out
  }
  async newFolder(parent: string, name: string) { this.need().newFolder(parent, name) }
  async rename(id: string, name: string) { this.need().rename(id, name) }
  async move(ids: string[], parent: string) { this.need().move(ids, parent) }
  async trash(ids: string[]) { this.need().trash(ids) }
  async restore(ids: string[]) { this.need().restore(ids) }
  async purge(ids: string[]) { this.need().purge(ids) }

  async pickAndUpload(what: 'files' | 'folder', parent: string) {
    this.need()
    const r = await dialog.showOpenDialog(this.window()!, { title: what === 'files' ? 'Choose files to upload' : 'Choose a folder to upload', buttonLabel: 'Upload', properties: what === 'files' ? ['openFile', 'multiSelections'] : ['openDirectory'] })
    return r.canceled ? [] : this.upload(r.filePaths, parent)
  }
  async upload(paths: string[], parent: string) { return this.need().upload(paths, parent) }
  async download(ids: string[]) {
    this.need()
    const r = await dialog.showOpenDialog(this.window()!, { title: 'Choose where to save', buttonLabel: 'Save here', defaultPath: app.getPath('downloads'), properties: ['openDirectory', 'createDirectory'] })
    if (r.canceled) return
    if (this.mount?.letter && r.filePaths[0].toUpperCase().startsWith(this.mount.letter)) throw new Error(`Your files are already on ${this.mount.letter}. Choose a folder on this laptop.`)
    await this.need().download(ids, r.filePaths[0])
  }
  async cancel(id: string) { this.need().cancel(id) }
  async retryTransfer(id: string) { this.need().retry(id) }
  async clearFinished() { this.need().clearFinished() }
}
