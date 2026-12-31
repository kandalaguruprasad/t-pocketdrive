/** The app's name, wherever people see it. */
export const NAME = 'T-PocketDrive'

// What the window and the main process say to each other.
import type { BackupStatus } from './core/backup.ts'
import type { Transfer } from './core/drive.ts'

export type Phase = 'starting' | 'key' | 'connecting' | 'login' | 'telegram-password' | 'create' | 'locked' | 'ready' | 'problem'

export interface LetterState {
  /** False in practice mode, which has no drive letter. */
  enabled: boolean
  status: 'off' | 'starting' | 'on' | 'stopping'
  /** Like "T:". */
  letter: string
  /** Files saved there that still have to be uploaded. */
  waiting: number
  error: string
  /** What has to be installed first. */
  needs: '' | 'winfsp' | 'rclone'
}

export interface AppState {
  phase: Phase
  demo: boolean
  online: boolean
  /** Shown while waiting, or the reason for a problem. */
  message: string
  qr: string
  wrongPassword: boolean
  account: string
  /** The most important ones. There can be thousands. */
  transfers: Transfer[]
  work: { active: number; failed: number; all: number }
  sync: { unsaved: boolean; error: string }
  stats: { files: number; bytes: number }
  letter: LetterState
  backup: { folders: BackupStatus[]; error: string }
  /** Goes up whenever the list of files changed. */
  rev: number
}

export interface Item {
  id: string
  parent: string
  name: string
  kind: 'folder' | 'file'
  size: number
  mtime: number
  trashed?: number
  /** It may have a small picture. */
  pic: boolean
  /** Folder names leading to it, for search results and the recycle bin. */
  where: string
}
export type View = { kind: 'folder'; id: string } | { kind: 'search'; text: string } | { kind: 'bin' }
export interface Listing { items: Item[]; path: { id: string; name: string }[]; missing?: boolean }
export interface FolderChoice { id: string; name: string; depth: number }

export interface Api {
  getState(): Promise<AppState>
  saveKey(apiId: string, apiHash: string): Promise<void>
  telegramPassword(password: string): Promise<void>
  createDrive(password: string, stayUnlocked: boolean): Promise<void>
  unlock(password: string, stayUnlocked: boolean): Promise<void>
  retry(): Promise<void>
  signOut(): Promise<void>
  changeKey(): Promise<void>
  lock(): Promise<void>
  openKeyPage(): Promise<void>
  list(view: View): Promise<Listing>
  folders(moving: string[]): Promise<FolderChoice[]>
  newFolder(parent: string, name: string): Promise<void>
  rename(id: string, name: string): Promise<void>
  move(ids: string[], parent: string): Promise<void>
  trash(ids: string[]): Promise<void>
  restore(ids: string[]): Promise<void>
  purge(ids: string[]): Promise<void>
  pickAndUpload(what: 'files' | 'folder', parent: string): Promise<string[]>
  upload(paths: string[], parent: string): Promise<string[]>
  download(ids: string[]): Promise<void>
  cancel(id: string): Promise<void>
  retryTransfer(id: string): Promise<void>
  clearFinished(): Promise<void>
  letterOn(): Promise<void>
  openLetter(): Promise<void>
  openWinFspPage(): Promise<void>
  /** `small` is a finished small picture (empty: there is none), `raw` the whole file to make one from. */
  thumb(id: string): Promise<{ small?: Uint8Array; raw?: Uint8Array }>
  saveThumb(id: string, small: Uint8Array): Promise<void>
  addBackup(): Promise<void>
  removeBackup(path: string): Promise<void>
  backUpNow(): Promise<void>
}
export const METHODS = ['getState', 'saveKey', 'telegramPassword', 'createDrive', 'unlock', 'retry', 'signOut', 'changeKey', 'lock', 'openKeyPage', 'list', 'folders', 'newFolder', 'rename', 'move', 'trash', 'restore', 'purge', 'pickAndUpload', 'upload', 'download', 'cancel', 'retryTransfer', 'clearFinished', 'letterOn', 'openLetter', 'openWinFspPage', 'thumb', 'saveThumb', 'addBackup', 'removeBackup', 'backUpNow'] as const satisfies (keyof Api)[]
