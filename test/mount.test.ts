import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { FolderBackend } from '../src/core/backend.ts'
import { Drive } from '../src/core/drive.ts'
import { Mount, freeLetter, unsent } from '../src/core/mount.ts'

async function setup(t: TestContext, env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcd-mount-'))
  const d = new Drive({ backend: new FolderBackend(path.join(dir, 'cloud')), file: path.join(dir, 'index.bin'), syncDelay: { idle: 5, busy: 5 } })
  await d.inspect(); await d.create('correct horse battery')
  Object.assign(process.env, env)
  const cache = path.join(dir, 'cache'), lost: string[] = [], info = path.join(dir, 'fake.json')
  const m = new Mount({ drive: d, rclone: [process.execPath, path.resolve('test/fake-rclone.mjs')], cache, letter: 'T:', isUp: () => fs.existsSync(info), onChange: () => {}, onLost: (w) => lost.push(w) })
  t.after(async () => { await m.stop(); await d.close(); for (const k of Object.keys(env)) delete process.env[k]; fs.rmSync(dir, { recursive: true, force: true }) })
  return { m, d, cache, lost, info: () => JSON.parse(fs.readFileSync(info, 'utf8')) }
}

test('starts, keeps secrets off the command line, and cleans up', async (t) => {
  const s = await setup(t, { RCLONE_EXTRA: 'from the user' })
  await s.m.start()
  const i = s.info()
  assert.equal(i.status, 207, 'rclone can reach the drive')
  assert.equal(i.leaked, false); assert.equal(i.extra, null)
  assert.deepEqual(i.args.slice(0, 3), ['mount', 'mcd:', 'T:'])
  await s.m.stop()
  assert.deepEqual(s.info(), { quit: true }, 'asked to quit, not killed')
  assert.equal(fs.existsSync(s.cache), false, 'no unencrypted copies left')
  assert.deepEqual(fs.readdirSync(path.dirname(s.cache)).filter((f) => f.startsWith('cache')), []); assert.deepEqual(s.lost, [])
})

test('files that were never uploaded survive turning it off', async (t) => {
  const s = await setup(t, { FAKE_DIRTY: '1' })
  await s.m.start(); await s.m.refresh()
  assert.equal(s.m.waiting, 3)
  await s.m.stop()
  assert.equal(await unsent(s.cache), 1); assert.ok(fs.existsSync(path.join(s.cache, 'vfs/mcd/doc')))
  // The next time, they are sent before the drive letter appears.
  delete process.env.FAKE_DIRTY
  const again = new Mount({ drive: s.d, rclone: [process.execPath, path.resolve('test/fake-rclone.mjs')], cache: s.cache, letter: 'T:', isUp: () => !!s.info().args, onChange: () => {}, onLost: () => {} })
  await again.start()
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(s.cache), 'runs'), 'utf8').trim().split('\n'), ['mount', 'serve', 'mount'])
  assert.equal(again.waiting, 0)
  await again.stop(); assert.equal(fs.existsSync(s.cache), false)
})

test('reports when rclone dies or cannot start', async (t) => {
  const s = await setup(t)
  await s.m.start()
  process.kill(s.info().pid)
  for (let i = 0; i < 100 && !s.lost.length; i++) await new Promise((r) => setTimeout(r, 50))
  assert.match(s.lost[0], /stopped working/)
  const f = await setup(t, { FAKE_FAIL: 'cannot find winfsp' })
  await assert.rejects(f.m.start(), /WinFsp is not installed/)
})

test('turning it off while it is starting leaves nothing running', async (t) => {
  const s = await setup(t), start = s.m.start()
  await s.m.stop()
  await assert.rejects(start, /turned off/)
  assert.deepEqual(fs.readdirSync(path.dirname(s.cache)).filter((f) => f.startsWith('cache')), [])
})

test('picks T: or the next free letter', () => {
  assert.equal(freeLetter(() => false), 'T:'); assert.equal(freeLetter((l) => 'TU'.includes(l)), 'V:')
  assert.throws(() => freeLetter(() => true))
})
