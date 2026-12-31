import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow, Menu, Tray, app, dialog, ipcMain, powerMonitor, powerSaveBlocker, session } from 'electron'
import { METHODS, NAME, type AppState } from '../shared.ts'
import { Controller, explain } from './controller.ts'
import { Settings } from './settings.ts'

const demo = process.argv.includes('--demo')
/** The real app has a drive letter and keeps running in the background. Practice mode does not, except in tests. */
const always = !demo || process.env.MCD_FULL === '1'
/** Started by Windows: stay out of the way unless the user has to do something. */
const hidden = process.argv.includes('--hidden')
app.setName(NAME)
/** The name before version 1.1. Its settings folder stays in use, so an update keeps the login and the open drive. */
const OLD_NAME = 'My Cloud Drive'
const home = (name: string) => path.join(app.getPath('appData'), name)
const oldHome = fs.existsSync(path.join(home(OLD_NAME), 'settings.bin'))
app.setPath('userData', process.env.MCD_DATA || home(demo ? `${NAME} (demo)` : oldHome ? OLD_NAME : NAME))

let win: BrowserWindow | null = null
let controller: Controller | null = null
let tray: Tray | null = null
let settings: Settings
let phase = ''
/** The page is drawn, so the window can appear without flashing. */
let drawn = false
const needsUser = () => ['key', 'login', 'telegram-password', 'create', 'locked'].includes(phase)
let quitting = false
let awake: number | null = null

const show = () => { win?.show(); if (win?.isMinimized()) win.restore(); win?.focus() }

function push(s: AppState) {
  if (win && !win.isDestroyed()) win.webContents.send('state', s)
  if (s.phase !== phase) {
    phase = s.phase
    if (drawn && needsUser() && !quitting) show()
  }
  tray?.setToolTip(s.letter.waiting ? `${NAME}: ${s.letter.waiting} still uploading` : !s.online ? `${NAME}: waiting for the internet` : NAME)
  // Keep the laptop from going to sleep in the middle of a transfer. The backup can wait when it runs on battery.
  const busy = s.transfers.some((t) => t.status === 'running' && !(t.backup && powerMonitor.isOnBatteryPower()))
  if (busy && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension')
  if (!busy && awake !== null) { powerSaveBlocker.stop(awake); awake = null }
}

/** Closing the window only hides it, so the drive stays available. */
function hide() {
  win?.hide()
  if (settings.secrets.toldTray) return
  settings.save({ toldTray: true })
  tray?.displayBalloon({ title: `${NAME} is still running`, content: 'Your drive stays in File Explorer. To stop it, right-click this icon and choose Quit.', iconType: 'info' })
}

function setUpBackground(c: Controller) {
  tray = new Tray(path.join(app.getAppPath(), 'assets', 'icon.ico'))
  tray.setToolTip(NAME)
  tray.on('click', show)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open drive in File Explorer', click: () => { c.openLetter().catch(show) } },
    { label: `Open ${NAME}`, click: show },
    { type: 'separator' },
    { label: 'Quit', click: () => void quit() },
  ]))
  // Only the installed app, and only once: whoever turns it off in Windows should not get it back.
  if (app.isPackaged && !demo && settings.secrets.startup !== NAME) {
    app.setLoginItemSettings({ openAtLogin: false, name: OLD_NAME })
    app.setLoginItemSettings({ openAtLogin: true, name: NAME, args: ['--hidden'] })
    settings.save({ startup: NAME })
  }
}

async function quit() {
  if (quitting) return
  // The folder backup goes on by itself at the next start, so it does not count.
  if (controller?.drive?.transfers.some((t) => !t.backup && (t.status === 'running' || t.status === 'queued')) || controller?.waiting) {
    show()
    const r = await dialog.showMessageBox(win!, { type: 'question', message: 'Files are still being transferred.', detail: controller.waiting ? 'If you quit now, they stop. Files you saved to the drive letter are kept on this laptop and sent the next time it is on.' : 'If you quit now, those transfers stop. You can start them again later.', buttons: ['Keep going', 'Quit anyway'], defaultId: 0, cancelId: 0 })
    if (r.response === 0) return
  }
  quitting = true
  win?.hide()
  tray?.destroy()
  tray = null
  // Changes are always saved on this laptop first, so a slow connection must not block closing.
  await Promise.race([controller?.stop(), new Promise((r) => setTimeout(r, 30_000))])
  app.exit(0)
}

if (!app.requestSingleInstanceLock() || process.argv.includes('--quit')) app.exit(0)
// The installer runs the app with --quit, to close it before replacing it.
app.on('second-instance', (_e, argv) => { if (argv.includes('--quit')) void quit(); else if (!argv.includes('--hidden')) show() })
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); void quit() } })

void app.whenReady().then(() => {
  Menu.setApplicationMenu(null)
  session.defaultSession.setPermissionRequestHandler((_w, _p, answer) => answer(false))
  win = new BrowserWindow({
    width: 1120, height: 740, minWidth: 720, minHeight: 500, show: false, title: NAME, icon: path.join(app.getAppPath(), 'assets', 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  const page = path.join(__dirname, 'index.html')
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.once('ready-to-show', () => { drawn = true; if (!hidden || needsUser()) show() })
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); if (always) hide(); else void quit() } })
  // Windows is shutting down and gives only a few seconds. Files still waiting are sent after the next start.
  win.on('session-end', () => { quitting = true; void controller?.stop() })

  settings = new Settings(app.getPath('userData'))
  const c = controller = new Controller({ dir: app.getPath('userData'), settings, demo, letter: always, window: () => win, push })
  ipcMain.handle('api', async (e, method: string, args: unknown[]) => {
    if (e.sender !== win?.webContents || !(METHODS as readonly string[]).includes(method)) return { error: 'Not allowed.' }
    try { return { value: await (c[method as keyof Controller] as (...a: unknown[]) => Promise<unknown>)(...args) } }
    catch (err) { return { error: explain(err) } }
  })
  if (always) setUpBackground(c)
  void win.loadFile(page)
  void c.start()
})
