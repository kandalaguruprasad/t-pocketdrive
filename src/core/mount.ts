// Shows the drive as a Windows drive letter by running rclone next to the app.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { DriveServer } from './dav.ts'
import type { Drive } from './drive.ts'
import { NAME } from '../shared.ts'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const run = (file: string, args: string[], timeout = 8000) => new Promise<string>((ok) => execFile(file, args, { windowsHide: true, timeout }, (_e, out) => ok(String(out))))

export const hasWinFsp = async () => /InstallDir/i.test(await run('reg', ['query', 'HKLM\\SOFTWARE\\WOW6432Node\\WinFsp', '/v', 'InstallDir']))

/**
 * File Explorer does not notice a network drive coming or going. It even remembers drives that are gone, and
 * shows them again with a red cross whenever another drive appears. So a closed drive needs two messages: the
 * one Windows itself sends when a network drive is disconnected (for that memory), and one for open windows.
 * What is said depends on the drive's state at that very moment, so a slow message can never be wrong.
 */
let told: Promise<unknown> = Promise.resolve()
/** The "computer" part of the drive's network name. */
const SERVER = 'Telegram'
/** With `label`, File Explorer shows "label (T:)" and not "label (\\Telegram) (T:)". A name the user gave the drive is kept. */
const tellExplorer = (letter: string, label = '') => told = told.then(() => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
Add-Type -Namespace Mcd -Name Shell -MemberDefinition '
[StructLayout(LayoutKind.Sequential)] public struct Volume { public int size, type, reserved, mask; public short flags; }
[DllImport("user32.dll")] public static extern int BroadcastSystemMessage(uint flags, ref uint who, uint msg, IntPtr w, ref Volume l);
[DllImport("kernel32.dll")] public static extern int GetLogicalDrives();
[DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern void SHChangeNotify(int e, uint f, string a, IntPtr b);'
$mask = 1 -shl ${letter.charCodeAt(0) - 65}
if ([Mcd.Shell]::GetLogicalDrives() -band $mask) {
  $label = '${label.replaceAll("'", "''")}'
  if ($label) {
    $key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MountPoints2\\##${SERVER}#' + $label
    if (-not (Test-Path -LiteralPath $key)) { [void](New-Item -Path $key -Force) }
    if (-not (Get-ItemProperty -LiteralPath $key)._LabelFromReg) { Set-ItemProperty -LiteralPath $key -Name _LabelFromReg -Value $label }
  }
  [Mcd.Shell]::SHChangeNotify(0x100, 0x1005, '${letter}\\', [IntPtr]::Zero)
  [Mcd.Shell]::SHChangeNotify(0x2000, 0x1005, '${letter}\\', [IntPtr]::Zero)
}
else {
  $v = New-Object Mcd.Shell+Volume; $v.size = 20; $v.type = 2; $v.mask = $mask; $v.flags = 2
  $who = [uint32]8
  [void][Mcd.Shell]::BroadcastSystemMessage(0x22, [ref]$who, 0x219, [IntPtr]0x8004, [ref]$v)
  [Mcd.Shell]::SHChangeNotify(0x80, 0x1005, '${letter}\\', [IntPtr]::Zero)
}`], 20_000))

/** T: if it is free, otherwise the next free letter. */
export function freeLetter(taken = (l: string) => fs.existsSync(l + ':\\')): string {
  const l = [...'TUVWXYZSRQPONMLKJIHGFE'].find((x) => !taken(x))
  if (!l) throw new Error('Windows has no free drive letter.')
  return l + ':'
}

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>((ok, no) => { s.once('error', no); s.listen(0, '127.0.0.1', ok) })
  const { port } = s.address() as net.AddressInfo
  await new Promise((r) => s.close(r))
  return port
}

/** Files that programs saved to the drive but that never finished uploading. rclone notes this next to its copies. */
export async function unsent(cache: string): Promise<number> {
  let n = 0
  const files = await fsp.readdir(path.join(cache, 'vfsMeta'), { recursive: true, withFileTypes: true }).catch((e) => { if (e.code === 'ENOENT') return []; throw e })
  for (const f of files) {
    if (!f.isFile()) continue
    // When a note cannot be read, assume the file matters.
    try { if (JSON.parse(await fsp.readFile(path.join(f.parentPath, f.name), 'utf8')).Dirty !== false) n++ } catch { n++ }
  }
  return n
}

export interface MountOptions {
  drive: Drive
  /** Program and leading arguments. */
  rclone: string[]
  /** Where rclone keeps open files. These are not encrypted, so they are removed when the drive is turned off. */
  cache: string
  onChange: () => void
  /** Called when rclone stops by itself. */
  onLost: (why: string) => void
  letter?: string
  /** Name shown in File Explorer. */
  label?: string
  isUp?: (letter: string) => boolean | Promise<boolean>
}

export class Mount {
  /** Empty until the drive starts. */
  letter: string
  /** Files saved to the drive that still have to be uploaded. */
  waiting = 0
  private o: MountOptions
  private server: DriveServer
  private child: ChildProcess | null = null
  private exited: Promise<void> = Promise.resolve()
  private stopping = false
  private log = ''
  private rc = { url: '', user: 'app', pass: crypto.randomBytes(32).toString('hex') }
  private timer: NodeJS.Timeout | null = null
  private get name() { return this.o.label ?? NAME }
  private get pidFile() { return this.o.cache + '.pid' }
  private get confFile() { return this.o.cache + '.conf' }

  constructor(o: MountOptions) {
    this.o = o
    this.letter = o.letter ?? ''
    this.server = new DriveServer(o.drive)
  }

  async start() {
    try {
      const before = await this.stopOrphan()
      this.letter ||= freeLetter() // only now: a leftover from a crash may have held the usual letter
      if (before && before !== this.letter && !this.o.isUp) void tellExplorer(before)
      await this.clean()
      const port = await this.server.listen()
      await fsp.mkdir(this.o.cache, { recursive: true })
      // Must be a file. With settings from the environment, rclone uses a new cache folder whenever the port
      // or secret changes, and would never find files that were still waiting to be uploaded.
      await fsp.writeFile(this.confFile, `[mcd]\ntype = webdav\nurl = http://127.0.0.1:${port}/\nvendor = rclone\nbearer_token = ${this.server.token}\n`, { mode: 0o600 })
      if (await unsent(this.o.cache)) await this.recover()
      // Never touch the drive with a blocking call: this same process has to answer it, so both would freeze.
      const isUp = this.o.isUp ?? ((l: string) => Promise.race([fsp.stat(l + '\\').then(() => true, () => false), sleep(3000).then(() => false)]))
      await this.launch(['mount', 'mcd:', this.letter, '--network-mode', '--volname', `\\\\${SERVER}\\${this.name}`, '--file-perms', '0700', '--dir-perms', '0700'], () => isUp(this.letter))
      this.shown = true
      if (!this.o.isUp) void tellExplorer(this.letter, this.name)
      void this.exited.then(() => { if (!this.stopping) void this.stop().then(() => this.o.onLost(this.why())) })
      this.poll()
    } catch (e) {
      await this.stop()
      await this.end() // in case stop() ran just before rclone was started
      await this.server.close()
      await this.tidy()
      throw e
    }
  }

  /**
   * Sends files that were left waiting last time, before the drive letter appears. rclone shows such a file
   * as empty if a program opens it right after this late upload, so nothing may be able to open it yet.
   */
  private async recover() {
    await this.launch(['serve', 'http', 'mcd:', '--addr', '127.0.0.1:0'], () => true)
    let calm = Date.now()
    do {
      if (this.stopping) throw new Error('The drive was turned off.')
      if (this.gone) throw new Error(this.why())
      await sleep(300)
      await this.refresh()
      if (this.o.drive.busy) calm = Date.now()
    } while ((this.waiting || (await unsent(this.o.cache))) && Date.now() - calm < 60_000) // one bad file must not block the drive forever
    await this.end()
    await this.clean()
  }

  private gone = false
  /** The drive letter has been visible in Windows. */
  private shown = false
  /** Starts rclone and waits until it works. */
  private async launch(args: string[], ready: () => boolean | Promise<boolean>) {
    const rcPort = await freePort()
    if (this.stopping) throw new Error('The drive was turned off.')
    this.rc.url = `http://127.0.0.1:${rcPort}/`
    this.log = ''
    this.gone = false
    const [file, ...first] = this.o.rclone
    const child = this.child = spawn(file, [...first, ...args,
      '--config', this.confFile, '--cache-dir', this.o.cache,
      '--vfs-cache-mode', 'full', '--vfs-cache-max-size', '20G', '--vfs-cache-max-age', '168h', '--vfs-cache-min-free-space', '2G', '--vfs-write-back', '2s',
      '--vfs-read-chunk-size', '4M', '--vfs-read-chunk-size-limit', '64M', '--dir-cache-time', '5s', '--transfers', '2', '--timeout', '1h', '--contimeout', '10s',
      '--rc', '--rc-addr', `127.0.0.1:${rcPort}`], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      // Never put secrets in the arguments: other programs can read a command line.
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('RCLONE_'))),
        RCLONE_RC_USER: this.rc.user, RCLONE_RC_PASS: this.rc.pass, RCLONE_USER: this.rc.user, RCLONE_PASS: this.rc.pass,
      },
    })
    child.stderr!.on('data', (d) => { this.log = (this.log + d).slice(-4000) })
    this.exited = new Promise((ok) => { child.once('error', (e) => { this.log += e.message; this.gone = true; ok() }); child.once('exit', () => { this.gone = true; ok() }) })
    if (child.pid) await fsp.writeFile(this.pidFile, `${child.pid} ${this.letter}`)
    for (const end = Date.now() + 30_000; ; await sleep(150)) {
      if (this.stopping) throw new Error('The drive was turned off.')
      if (this.gone) throw new Error(this.why())
      if ((await ready()) && (await this.call('vfs/stats').catch(() => null))) return
      if (Date.now() > end) throw new Error('Windows did not show the drive in time. Try again.')
    }
  }

  /** Asks rclone to quit, which also removes the drive letter properly. */
  private async end() {
    const child = this.child
    if (!child?.pid || this.gone) return
    const asked = this.call('core/quit').catch(() => {})
    await Promise.race([this.exited, asked.then(() => sleep(5000))])
    child.kill()
    await Promise.race([this.exited, sleep(3000)])
  }

  /** Turns the drive off. Files still waiting stay on this laptop and are sent the next time it is on. */
  async stop(): Promise<void> {
    if (this.stopping) { await this.done; return }
    this.stopping = true
    this.done = this.shutdown()
    await this.done
  }
  private done: Promise<void> = Promise.resolve()

  private async shutdown() {
    if (this.timer) clearTimeout(this.timer)
    await this.end()
    await this.server.close()
    await this.tidy()
    if (this.shown && !this.o.isUp) await tellExplorer(this.letter)
    this.o.onChange()
  }

  private async tidy() {
    await fsp.rm(this.pidFile, { force: true })
    await fsp.rm(this.confFile, { force: true })
    await this.clean().catch(() => {}) // tried again at the next start
  }

  /** Removes the unencrypted copies, unless one of them was never uploaded. */
  private async clean() { if (!(await unsent(this.o.cache))) await fsp.rm(this.o.cache, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }

  /** If the app crashed, its rclone may still be running and hold the drive letter. Returns that letter. */
  private async stopOrphan(): Promise<string> {
    const [id, letter = ''] = (await fsp.readFile(this.pidFile, 'utf8').catch(() => '')).split(' ')
    const pid = Number(id)
    if (!pid) return ''
    // Windows reuses numbers, so check that it really is the same program.
    const list = await run('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`])
    if (list.trim().toLowerCase() === path.resolve(this.o.rclone[0]).toLowerCase()) { try { process.kill(pid) } catch { /* already gone */ } await sleep(500) }
    await fsp.rm(this.pidFile, { force: true })
    return /^[A-Z]:$/.test(letter) ? letter : ''
  }

  private async call(what: string): Promise<Record<string, any>> {
    const r = await fetch(this.rc.url + what, { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(`${this.rc.user}:${this.rc.pass}`).toString('base64') }, signal: AbortSignal.timeout(4000) })
    if (!r.ok) throw new Error(`rclone answered ${r.status}`)
    return await r.json() as Record<string, any>
  }

  private poll() {
    this.timer = setTimeout(async () => {
      await this.refresh()
      if (!this.stopping) this.poll()
    }, 1500)
  }

  async refresh() {
    const c = (await this.call('vfs/stats').catch(() => null))?.diskCache
    const n = c ? (c.uploadsInProgress ?? 0) + (c.uploadsQueued ?? 0) : this.waiting
    if (n !== this.waiting) { this.waiting = n; this.o.onChange() }
  }

  private why() {
    if (/cannot find winfsp/i.test(this.log)) return 'WinFsp is not installed, or Windows needs a restart to finish installing it.'
    const last = this.log.trim().split('\n').at(-1)?.replace(/^[\d/]+ [\d:]+ \w+\s*:\s*/, '').trim()
    return `The drive letter stopped working.${last ? ` (${last.slice(0, 200)})` : ''}`
  }
}
