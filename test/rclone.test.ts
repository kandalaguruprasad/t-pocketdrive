// The real rclone against the drive helper, without a drive letter. Skipped until "npm run get-tools" was run.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { FolderBackend } from '../src/core/backend.ts'
import { DriveServer } from '../src/core/dav.ts'
import { Drive } from '../src/core/drive.ts'
import { ROOT } from '../src/core/index.ts'

const exe = path.resolve('vendor/rclone.exe')
test('the real rclone can copy, compare, rename and delete', { skip: !fs.existsSync(exe) }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcd-rclone-'))
  const d = new Drive({ backend: new FolderBackend(path.join(dir, 'cloud')), file: path.join(dir, 'index.bin'), partChunks: 4, syncDelay: { idle: 5, busy: 5 } })
  await d.inspect(); await d.create('correct horse battery')
  const s = new DriveServer(d), port = await s.listen()
  t.after(async () => { await s.close(); await d.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const rclone = (...a: string[]) => new Promise<string>((ok, no) => execFile(exe, [...a, '--config', '', '--retries', '1', '--low-level-retries', '1'], {
    env: { ...process.env, RCLONE_CONFIG_MCD_TYPE: 'webdav', RCLONE_CONFIG_MCD_URL: `http://127.0.0.1:${port}/`, RCLONE_CONFIG_MCD_VENDOR: 'rclone', RCLONE_CONFIG_MCD_BEARER_TOKEN: s.token },
  }, (e, out, err) => (e ? no(new Error(err)) : ok(out + err))))
  const src = path.join(dir, 'src')
  fs.mkdirSync(path.join(src, 'Föld & er/100% #1'), { recursive: true })
  fs.writeFileSync(path.join(src, 'Föld & er/100% #1/big [x].bin'), crypto.randomBytes(5e6)); fs.writeFileSync(path.join(src, 'Föld & er/हिन्दी + a.txt'), 'hi'); fs.writeFileSync(path.join(src, 'empty'), '')
  fs.utimesSync(path.join(src, 'empty'), 1e9, 1e9)
  await rclone('copy', src, 'mcd:')
  assert.match(await rclone('check', src, 'mcd:', '--download'), /0 differences found/)
  assert.match(await rclone('copy', src, 'mcd:', '-v'), /Transferred:\s+0 B/, 'unchanged files are not sent again, so dates survive')
  await rclone('moveto', 'mcd:empty', 'mcd:Föld & er/renamed'); await rclone('mkdir', 'mcd:new')
  assert.deepEqual(d.index.children(ROOT).map((e) => e.name).sort(), ['Föld & er', 'new'])
  assert.match(await rclone('about', 'mcd:'), /Used/)
  await rclone('purge', 'mcd:Föld & er')
  assert.deepEqual(d.index.bin().map((e) => e.name), ['Föld & er'])
})
