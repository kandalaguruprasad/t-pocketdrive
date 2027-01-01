<div align="center">

<img src="assets/icon.png" width="88" alt="">

# T-PocketDrive

**An encrypted cloud drive for Windows that lives in your own Telegram account.**<br>
It shows up in File Explorer as drive `T:`. There is no server in between.

### 100% free · Unlimited storage

![Price: free](https://img.shields.io/badge/price-free-2ea44f)
![Storage: unlimited](https://img.shields.io/badge/storage-unlimited-2ea44f)
[![Tests](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)
![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%7C%2011-0b6b57)
![TypeScript](https://img.shields.io/badge/TypeScript-Electron%20%2B%20React-3178c6)
[![MIT licence](https://img.shields.io/badge/licence-MIT-555)](LICENSE)

[Download](../../releases/latest) · [Price and storage](#price-and-storage) · [How it works](#how-it-works) · [Security](#security) · [Built with AI](#built-with-ai) · [Guide](docs/GUIDE.md)

</div>

<div align="center">

**On the PC, it sits next to the normal disk:**

<img src="docs/explorer.png" alt="File Explorer with the C: disk, and T-PocketDrive as drive T:"><br>
<sub>Illustration with example content</sub>

**And it has its own window:**

</div>

![The app window with files and folders](docs/app-files.png)

## Price and storage

| | |
|---|---|
| **Price** | **Free.** No subscription, no trial, no ads. A normal Telegram account is enough; Telegram Premium is not needed. |
| **Total storage** | **Unlimited**, as offered in [Telegram's terms](https://telegram.org/tos). |
| **Size of one file** | Telegram allows 2 GB per file. The app splits bigger files into parts and joins them again. The largest one tested so far is 10 GB. |
| **Space on the PC** | Files stay in Telegram. Only recently used ones are kept on the PC for a while, up to about 20 GB. |

The storage belongs to Telegram, which can change its rules at any time. File Explorer shows "1 PB free" for `T:` because Windows needs a number there; it is not a measured amount.

## Why

An external hard disk has to be carried, connected and not lost. Cloud storage beyond the small free plans costs money every month, and the provider can usually read the files. This project tries a third way: use storage that an existing Telegram account already offers, encrypt everything on the PC first, and make it feel like a normal Windows drive.

## What it does

- **A real drive letter.** Save to `T:` from Word, Excel or any other program. It starts with Windows and stays on.
- **Everything is encrypted** on the PC before upload: contents, file names and folders.
- **Large files.** Files above Telegram's size limit are split and joined again automatically.
- **Automatic folder backup.** Choose folders, and changes are copied by themselves.
- **Several PCs.** The same files on each, with changes from two PCs merged instead of overwritten.
- **Recycle bin, search and picture previews**, in light and dark mode.
- **No server, no tracking.** The app talks directly to Telegram.

| Picture previews | Folder backup |
|---|---|
| ![Picture previews in a photo folder](docs/app-photos.png) | ![The backup page with three folders](docs/app-backup.png) |

<sub>The app pictures were taken in practice mode, with example files.</sub>

## How it works

```mermaid
flowchart LR
  A["File Explorer<br>drive T:"] --> R["rclone + WinFsp"]
  R --> H["Local helper<br>(WebDAV, this PC only)"]
  W["App window"] --> C
  B["Folder backup"] --> C
  H --> C["Drive core<br>file list, uploads, merging"]
  C --> E["Encryption<br>AES-256-GCM"]
  E --> T[("Private Telegram<br>channel")]
```

1. A file arrives through the drive letter, the window or the backup.
2. It gets its own random key and is encrypted in 512 KiB pieces.
3. The encrypted parts are stored as messages in a private channel that the app creates.
4. An encrypted list of all files is updated. It holds the names, folders and keys.

Opening a file does the same in reverse, and only downloads the parts that are needed.

### Problems worth reading about

| Problem | Solution | Code |
|---|---|---|
| Two PCs save at the same moment | Each looks again after saving and merges; deletions are remembered, so nothing comes back | [`drive.ts`](src/core/drive.ts), [`index.ts`](src/core/index.ts) |
| The PC crashes during a save | The list is on disk before Windows hears "done"; unfinished uploads continue at the next start | [`drive.ts`](src/core/drive.ts) |
| Programs read files in random places | Pieces are encrypted separately, so any part can be read and checked on its own | [`crypto.ts`](src/core/crypto.ts) |
| Programs use odd names and lock files | Names are kept exactly; temporary files stay out of the recycle bin | [`dav.ts`](src/core/dav.ts) |
| The drive helper stops | The app notices and brings the drive back | [`mount.ts`](src/core/mount.ts) |

## Security

- The encryption password goes through **scrypt** (N = 2¹⁷) and unlocks a random master key. **It is never sent anywhere and cannot be reset.**
- Every file has its own random key. Damaged or changed data is refused, not opened.
- Telegram can still see how many encrypted files there are, roughly how big they are, and when they were uploaded.
- While the app runs, recently used files are cached **unencrypted** on the PC, up to about 20 GB, so that programs open them quickly. The cache is removed when the app is quit or locked.
- Login data is protected by the Windows account. The window runs in Electron's sandbox, without direct access to files.
- The code has **not** been checked by an independent security expert.

## Install

You need Windows 10 or 11 (64-bit) and Telegram on your phone.

1. Download the zip from the [latest release](../../releases/latest), choose **Extract All**, and open **Install**. The app is not code-signed, so Windows may show a warning.
2. Create your own free `api_id` and `api_hash` at [my.telegram.org](https://my.telegram.org), and enter them in the app. Never share them.
3. Scan the QR code with Telegram on your phone.
4. Choose an encryption password and keep it somewhere safe. Without it, nobody can open the files.

**On a new PC:** do the same with the same Telegram account and the same encryption password. Your files appear again.

## Run from source

Needs [Node.js](https://nodejs.org) 24 or newer and [Git](https://git-scm.com).

```powershell
git clone https://github.com/kandalaguruprasad/t-pocketdrive.git
cd t-pocketdrive
npm run setup        # libraries and Electron
npm run demo         # practice mode: no Telegram account needed, files stay on the PC
```

| Command | What it does |
|---|---|
| `npm test` | Runs the automated tests |
| `npm run typecheck` | Checks the types |
| `npm run get-tools` | Downloads rclone and WinFsp for the drive letter, and verifies them |
| `npm start` | Runs the real app without installing it |
| `npm run install-app` | Installs or updates it for the current Windows account |
| `npm run remove-app` | Removes it; the files stay in Telegram |
| `npm run pack` | Makes the zip for another PC |

## Tests

44 automated tests cover encryption, merging, crashes in the middle of a save, the drive letter and the backup. They use a simulated Telegram, so they need no account. GitHub runs them on Windows for every change.

By hand, with a real Telegram account: a 10 GB zip was uploaded through `T:`, removed from the PC's cache, and opened again. A sample of six files, taken from different places inside it, came back intact.

## Built with AI

I'm a [Frontend Product Engineer](https://mrkgp.com). I built this project together with **Claude Code**, Anthropic's AI coding assistant, to get from idea to finished app faster. It shows how I use AI to build and ship a complete application.

- **My part:** the goal and the rules (no server of its own, always on, works like the `C:` drive), the decisions along the way, trying it on a real PC with a real account, and reporting what was wrong.
- **The AI's part:** writing the code and tests under that direction, finding causes, and explaining the options.

What I took from it: decide the rules first, build in small versions that can each be used, ask for proof instead of "it works", and test with real files. Several bugs only showed up that way, such as a message that said "Everything is saved" while a large upload was still running.

## Limits

- Windows only. No phone app, no web page and no sharing links.
- **Telegram is not a backup service.** Limits can change and accounts can be lost, so keep another copy of anything you cannot replace.
- Telegram slows down accounts that send very many files, so thousands of small files can take hours.
- Using it on several PCs was tested with two copies of the app on one PC.

## Code map

```text
src/core/    encryption, file list, uploads, backup, Telegram, drive letter
src/main/    the Electron app: window, tray icon, settings
src/ui/      the window, in React
test/        automated tests
```

## Licence

[MIT](LICENSE). The app uses other open source projects, listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), including WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos.

This is an independent project. It is not made, approved or supported by Telegram. Use it within [Telegram's terms](https://telegram.org/tos).
