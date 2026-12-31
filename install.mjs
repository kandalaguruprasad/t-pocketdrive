// Puts the app into this Windows account's own programs folder, with shortcuts. No administrator rights needed.
//   node install.mjs            install or update
//   node install.mjs --remove   remove the app; files in Telegram and the settings stay
//   node install.mjs --pack     make a zip file that installs the app on another PC
//   node install.mjs --links    repair the desktop and Start menu shortcuts
//   --to <folder>               for tests: another folder, and no shortcuts
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** The app's name before version 1.1. An installed copy is replaced. */
const NAME = 'T-PocketDrive', OLD_NAME = 'My Cloud Drive', here = import.meta.dirname
const at = process.argv.indexOf('--to'), test = at > 0
const target = test ? path.resolve(process.argv[at + 1]) : path.join(process.env.LOCALAPPDATA, 'Programs', NAME)
const exe = path.join(target, NAME + '.exe')
const ps = (code) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], { stdio: ['ignore', 'pipe', 'inherit'] })
const quote = (s) => `'${s.replaceAll("'", "''")}'`
const linksOf = (name) => `@([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')) | % { Join-Path $_ ${quote(name + '.lnk')} }`
const LINKS = linksOf(NAME)

/** Makes or repairs the shortcuts, and tells Windows to draw their icons again. */
function links() {
  const icon = path.join(target, 'resources/app/assets/icon.ico')
  if (!fs.existsSync(exe) || !fs.existsSync(icon)) throw new Error(`${NAME} is not completely installed in ${target}.`)
  ps(`$w = New-Object -ComObject WScript.Shell
Add-Type -Namespace Mcd -Name Shell -MemberDefinition '[DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern void SHChangeNotify(int e, uint f, string a, IntPtr b);'
${LINKS} | % { $l = $w.CreateShortcut($_); $l.TargetPath = ${quote(exe)}; $l.WorkingDirectory = ${quote(target)}; $l.IconLocation = ${quote(icon)}; $l.Description = 'Your files in Telegram, encrypted'; $l.Save(); [Mcd.Shell]::SHChangeNotify(0x2000, 0x1005, $_, [IntPtr]::Zero) }
[Mcd.Shell]::SHChangeNotify(0x8000000, 0x1000, $null, [IntPtr]::Zero)`)
}

/** Asks a running copy to close, and waits until Windows lets go of its files. */
async function free(target, name) {
  const exe = path.join(target, name + '.exe')
  if (!fs.existsSync(target)) return
  // Only ever touch a folder that really holds this app.
  if (!fs.existsSync(exe)) throw new Error(`${target} exists but does not contain ${name}. Nothing was changed.`)
  spawn(exe, ['--quit'], { stdio: 'ignore' })
  const old = target + '.old'
  fs.rmSync(old, { recursive: true, force: true })
  for (let i = 0; ; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    try { fs.renameSync(target, old); break }
    catch (e) { if (i >= 60) throw new Error(`${name} is still open. Close it (right-click its icon next to the clock, then Quit) and try again. Nothing was changed.`, { cause: e }) }
  }
  return old
}

/** Builds the app and puts everything it needs into one folder. */
function prepare(fresh) {
  if (!fs.existsSync(path.join(here, 'vendor/rclone.exe'))) throw new Error('Run "npm run get-tools" first.')
  execFileSync(process.execPath, [path.join(here, 'build.mjs')], { cwd: here, stdio: 'inherit' })
  const inside = path.join(fresh, 'resources/app')
  fs.rmSync(fresh, { recursive: true, force: true })
  fs.cpSync(path.join(here, 'node_modules/electron/dist'), fresh, { recursive: true })
  fs.renameSync(path.join(fresh, 'electron.exe'), path.join(fresh, NAME + '.exe'))
  fs.rmSync(path.join(fresh, 'resources/default_app.asar'), { force: true })
  for (const d of ['dist', 'assets', 'vendor', 'node_modules/@mtcute/wasm']) fs.cpSync(path.join(here, d), path.join(inside, d), { recursive: true, filter: (f) => !f.endsWith('.msi') })
  for (const f of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) fs.copyFileSync(path.join(here, f), path.join(inside, f))
  const { name, productName, version, type, main } = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'))
  fs.writeFileSync(path.join(inside, 'package.json'), JSON.stringify({ name, productName, version, type, main }))
}

if (process.argv.includes('--links')) {
  links()
  console.log('The shortcuts were repaired.')
} else if (process.argv.includes('--pack')) {
  const out = path.join(here, 'out'), dir = path.join(out, NAME + ' for another PC'), zip = dir + '.zip'
  fs.rmSync(out, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  prepare(path.join(dir, 'app'))
  fs.copyFileSync(path.join(here, 'assets/Install.cmd'), path.join(dir, 'Install.cmd'))
  const msi = path.join(here, 'vendor/winfsp.msi')
  if (fs.existsSync(msi)) fs.copyFileSync(msi, path.join(dir, 'winfsp.msi'))
  else console.log('Without vendor/winfsp.msi, WinFsp has to be installed by hand on the other PC.')
  execFileSync(process.env.SystemRoot + '\\System32\\tar.exe', ['-a', '-cf', zip, '-C', out, path.basename(dir)])
  fs.rmSync(dir, { recursive: true, force: true })
  console.log(`${zip} (${Math.round(fs.statSync(zip).size / 1e6)} MB)`)
} else if (process.argv.includes('--remove')) {
  const old = await free(target, NAME)
  if (old) fs.rmSync(old, { recursive: true, force: true })
  if (!test) ps(`${LINKS} | ? { Test-Path $_ } | Remove-Item; Remove-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ${quote(NAME)} -ErrorAction SilentlyContinue; exit 0`)
  console.log(`${NAME} was removed. Your files are still in Telegram.`)
} else {
  // Everything is prepared next to the old version, which is only replaced at the very end.
  const fresh = target + '.new'
  prepare(fresh)
  const old = [await free(path.join(path.dirname(target), OLD_NAME), OLD_NAME), await free(target, NAME)]
  fs.renameSync(fresh, target)
  for (const dir of old) if (dir) fs.rmSync(dir, { recursive: true, force: true })
  if (!test) {
    links()
    // The app makes its own startup entry when it starts. "exit 0": nothing left to remove is not an error.
    ps(`${linksOf(OLD_NAME)} | ? { Test-Path $_ } | Remove-Item; Remove-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ${quote(OLD_NAME)} -ErrorAction SilentlyContinue; exit 0`)
    console.log(`${NAME} is installed, with an icon on the desktop and in the Start menu.`)
  } else console.log('installed to ' + target)
}
