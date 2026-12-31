// Saved settings. Everything private is encrypted by Windows for this user account.
import fs from 'node:fs'
import path from 'node:path'
import { safeStorage } from 'electron'
import type { BackupFolder } from '../core/backup.ts'
import type { ChannelRef } from '../core/telegram.ts'

export interface Secrets {
  apiId?: number
  apiHash?: string
  session?: string
  channel?: ChannelRef
  /** Only when "stay unlocked" was chosen. */
  master?: string
  /** Folders that are backed up, and the drive they belong to: another account must not get them by itself. */
  backup?: { vault: string; folders: BackupFolder[] }
  /** The app name that was set up to start with Windows. Only done once, so turning it off in Windows is respected. */
  startup?: string
  /** The user was told that the app keeps running when its window is closed. */
  toldTray?: boolean
}

export class Settings {
  secrets: Secrets = {}
  private file: string
  constructor(dir: string) {
    this.file = path.join(dir, 'settings.bin')
    fs.mkdirSync(dir, { recursive: true })
    let raw: Buffer
    try { raw = fs.readFileSync(this.file) } catch { return }
    try { this.secrets = JSON.parse(safeStorage.decryptString(raw)) }
    catch { fs.renameSync(this.file, this.file + '.unreadable') } // e.g. copied from another computer
  }
  save(change: Partial<Secrets>) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows could not protect your login, so it was not saved.')
    Object.assign(this.secrets, change)
    fs.writeFileSync(this.file + '.tmp', safeStorage.encryptString(JSON.stringify(this.secrets)))
    fs.renameSync(this.file + '.tmp', this.file)
  }
}
