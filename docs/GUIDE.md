# Guide

How the parts of My Cloud Drive behave in daily use. For setup, see the [README](../README.md).

## The drive in File Explorer

Your files are on `T:`, from the moment you sign in to Windows. It needs two free tools: rclone and WinFsp. Both come with the Windows download; from source, `npm run get-tools` fetches them.

- The app runs in the background, with an icon next to the clock. Closing its window does not stop it; Quit in the icon's menu does.
- It opens from the file list saved on this laptop and connects to Telegram afterwards. Opening a file that is not on this laptop needs the internet.
- Recently used files are kept **unencrypted** on this laptop while the app runs, up to about 20 GB. They are removed when the app is quit or locked, or at the next start.
- A file that was not uploaded yet is kept until it has been. After a restart those are sent first, and `T:` appears when they are done.
- Replaced and deleted files go to the recycle bin in the app.
- With "Stay unlocked", the key is saved protected by your Windows account. Anyone who can use that account can open your files.

## Folder backup

Under Backup you choose folders of this computer. They are copied to `Backup / <computer name> / <folder>` in your drive, and again whenever something changes.

- One direction only. Deleting or renaming a file here keeps the old copy in the drive. A changed file replaces its copy, and the old version goes to the recycle bin.
- A file that changes all the time is copied at most every 10 minutes. Everything is checked again every hour and at every start.
- Not copied: temporary files, links, `AppData`, empty folders, and files that OneDrive keeps online only.
- Every file is one message to Telegram, which slows down accounts that send very many. Thousands of small files can take hours or days.

## Several PCs

1. Install the app on the other PC from the same download.
2. Enter the same `api_id` and `api_hash`, scan the QR code with the same Telegram account, and enter the same encryption password.

Changes made on one PC appear on the others within about a minute. When the same file is changed on two PCs at the same time, both versions are kept. Each PC has its own backup folders.

## Small pictures

Photos have a small picture in the list, and "Show pictures" makes them bigger. They are kept encrypted on this laptop. A photo that was not uploaded from this window is downloaded once when it comes on screen, up to 30 MB. Videos have a picture only on the PC that uploaded them through the window or the backup.

Telegram is not a backup service. Keep another copy of anything you cannot replace.
