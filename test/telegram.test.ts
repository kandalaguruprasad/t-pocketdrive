// Runs the real Telegram code against a pretend server that answers with Telegram's own message formats.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Long, tl } from '@mtcute/core'
import { CHUNK, PLAIN } from '../src/core/crypto.ts'
import { Drive } from '../src/core/drive.ts'
import { ROOT } from '../src/core/index.ts'
import { TelegramAccount } from '../src/core/telegram.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
function fakeTelegram() {
  const blocks = new Map<string, Map<number, Buffer>>()
  const messages = new Map<number, any>()
  const files = new Map<string, Buffer>()
  const channels: any[] = []
  const calls: string[] = []
  let nextId = 1, ref = 1
  const s = { blocks, messages, files, channels, calls, expireLinks: () => { ref++ } }
  const page = (list: any[]) => ({ _: 'messages.channelMessages', pts: 1, count: list.length, messages: list.map(fresh), topics: [], chats: channels, users: [] })
  const fresh = (m: any) => { const c = structuredClone({ ...m, media: undefined }); const d = m.media.document; return { ...c, media: { ...m.media, document: { ...d, fileReference: Buffer.from([ref]) } } } }
  const call = async (r: any): Promise<any> => {
    calls.push(r._)
    switch (r._) {
      case 'upload.saveFilePart': case 'upload.saveBigFilePart': {
        const k = r.fileId.toString()
        if (!blocks.has(k)) blocks.set(k, new Map())
        assert.ok(r.bytes.length <= CHUNK)
        blocks.get(k)!.set(r.filePart, Buffer.from(r.bytes))
        return true
      }
      case 'channels.createChannel': {
        const c = { _: 'channel', id: 777, accessHash: Long.fromNumber(42), title: r.title, about: r.about, creator: true, broadcast: true, photo: { _: 'chatPhotoEmpty' }, date: 1 }
        channels.push(c)
        return { _: 'updates', updates: [], users: [], chats: [c], date: 1, seq: 0 }
      }
      case 'users.getUsers': return [{ _: 'user', id: 5, self: true, firstName: 'Test' }]
      case 'channels.getChannels': return { _: 'messages.chats', chats: channels }
      case 'messages.getDialogs': return { _: 'messages.dialogs', dialogs: [], messages: [], chats: [], users: [] }
      case 'messages.sendMedia': {
        assert.equal(r.peer.channelId, 777)
        const f = r.media.file, got = blocks.get(f.id.toString())!
        assert.equal(got.size, f.parts)
        const data = Buffer.concat([...got.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]))
        const id = nextId++
        files.set(String(id), data)
        const m = { _: 'message', id, peerId: { _: 'peerChannel', channelId: 777 }, date: 1, message: r.message, post: true,
          media: { _: 'messageMediaDocument', document: { _: 'document', id: Long.fromNumber(id), accessHash: Long.ONE, fileReference: Buffer.from([ref]), date: 1, mimeType: r.media.mimeType, size: data.length, dcId: 2, attributes: r.media.attributes } } }
        messages.set(id, m)
        return { _: 'updates', users: [], chats: channels, date: 1, seq: 0, updates: [{ _: 'updateMessageID', id, randomId: r.randomId }, { _: 'updateNewChannelMessage', message: m, pts: 1, ptsCount: 1 }] }
      }
      case 'channels.getMessages': return page(r.id.map((i: any) => messages.get(i.id)).filter(Boolean))
      case 'messages.getHistory': return page([...messages.values()].reverse().slice(0, r.limit))
      case 'messages.search': return page([...messages.values()].reverse().filter((m) => m.message.includes(r.q)).slice(0, r.limit))
      case 'channels.deleteMessages': for (const id of r.id) messages.delete(id); return { _: 'messages.affectedMessages', pts: 1, ptsCount: 1 }
      case 'upload.getFile': {
        if (r.location.fileReference[0] !== ref) throw new tl.RpcError(400, 'FILE_REFERENCE_EXPIRED')
        return { _: 'upload.file', type: { _: 'storage.fileUnknown' }, mtime: 1, bytes: files.get(r.location.id.toString())!.subarray(r.offset, r.offset + r.limit) }
      }
      default: throw new Error('unexpected call ' + r._)
    }
  }
  return { s, call }
}

test('the whole journey through the Telegram code', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcd-tg-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { s, call } = fakeTelegram()
  const acc = new TelegramAccount(1, 'x', { onConnection() {}, onWait() {} })
  t.after(() => acc.close())
  const inner = (acc.client as any)._client // the library's own methods talk to this one
  Object.assign(inner, { connect: () => { throw new Error('tests must stay offline') }, call, getPoolSize: async () => 2, handleClientUpdate() {} })

  assert.equal(await acc.name(), 'Test')
  const { ref, backend } = await acc.storage()
  assert.deepEqual(ref, { id: 777, hash: '42' })
  assert.match(s.channels[0].about, /#mcd-storage-v1/)
  assert.equal((await acc.storage(ref)).ref.id, 777)
  assert.equal(s.channels.length, 1, 'must not create a second channel')

  const open = (n: string) => new Drive({ backend, file: path.join(dir, n), partChunks: 25, syncDelay: { idle: 5, busy: 5 } })
  const d = open('one')
  assert.equal(await d.inspect(), 'new')
  await d.create('correct horse battery')
  const data = crypto.randomBytes(30 * PLAIN + 9) // over 10 MB, so both of Telegram's upload methods are used
  fs.writeFileSync(path.join(dir, 'holiday-video.mp4'), data)
  await d.upload([path.join(dir, 'holiday-video.mp4')], ROOT); await d.idle()
  assert.deepEqual(d.transfers.map((x) => [x.status, x.error]), [['done', undefined]])
  await d.close()
  assert.ok(s.calls.includes('upload.saveBigFilePart') && s.calls.includes('upload.saveFilePart'))
  for (const m of s.messages.values()) assert.ok(!JSON.stringify([m.message, m.media.document.attributes]).includes('holiday'))

  const e = open('two')
  assert.equal(await e.inspect(), 'locked')
  await e.unlock('correct horse battery')
  const out = path.join(dir, 'out'); fs.mkdirSync(out)
  // Links expire in the middle of the download; the app has to ask for new ones.
  const wrapped = inner.call
  let n = 0
  Object.assign(inner, { call: (r: any) => { if (r._ === 'upload.getFile' && ++n === 9) s.expireLinks(); return wrapped(r) } })
  await e.download([e.index.children(ROOT)[0].id], out); await e.idle()
  assert.deepEqual(e.transfers.map((x) => [x.status, x.error]), [['done', undefined]])
  assert.ok(fs.readFileSync(path.join(out, 'holiday-video.mp4')).equals(data))

  e.trash([e.index.children(ROOT)[0].id]); e.purge([e.index.bin()[0].id]); await e.close()
  assert.ok([...s.messages.values()].every((m) => m.message === '#mcdindex'), 'only file lists may remain')
})
