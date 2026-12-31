// Small pictures. They are decoded here, in the window's sandbox, never in the main program:
// a picture from the internet could be made to attack whatever opens it.
import { useEffect, useRef, useState } from 'react'
import { api } from './util.ts'

const SIZE = 320
const made = new Map<string, string>()
const queue: { id: string; go: () => Promise<void> }[] = []
let active = 0

function next() {
  // The latest first: that is what the user is looking at now.
  while (active < 3 && queue.length) {
    const q = queue.pop()!
    active++
    void q.go().catch(() => {}).finally(() => { active--; next() })
  }
}

async function shrink(raw: Uint8Array): Promise<Uint8Array> {
  const full = await createImageBitmap(new Blob([raw as BlobPart]))
  const f = Math.min(1, SIZE / Math.max(full.width, full.height))
  const c = new OffscreenCanvas(Math.max(1, Math.round(full.width * f)), Math.max(1, Math.round(full.height * f)))
  const x = c.getContext('2d')!
  x.imageSmoothingQuality = 'high'
  x.drawImage(full, 0, 0, c.width, c.height)
  full.close()
  return new Uint8Array(await (await c.convertToBlob({ type: 'image/webp', quality: 0.82 })).arrayBuffer())
}

async function load(id: string): Promise<string> {
  const r = await api.thumb(id)
  let small = r.small
  if (r.raw) {
    small = await shrink(r.raw).catch(() => new Uint8Array(0)) // not a real picture: remember that too
    await api.saveThumb(id, small)
  }
  return small?.length ? URL.createObjectURL(new Blob([small as BlobPart])) : ''
}

/** The picture of a file once it is on screen; until then, and for other files, `children`. */
export function Thumb({ id, children }: { id: string; children: React.ReactNode }) {
  const [url, setUrl] = useState(made.get(id) ?? ''), box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (made.has(id)) { setUrl(made.get(id)!); return }
    let gone = false
    const q = { id, go: async () => {
      const u = made.get(id) ?? await load(id)
      made.set(id, u)
      if (made.size > 3000) { const [old, was] = made.entries().next().value!; made.delete(old); if (was) URL.revokeObjectURL(was) }
      if (!gone) setUrl(u)
    } }
    const drop = () => { const at = queue.indexOf(q); if (at >= 0) queue.splice(at, 1) }
    const seen = new IntersectionObserver((e) => { drop(); if (e.at(-1)!.isIntersecting) { queue.push(q); next() } }, { rootMargin: '150px' })
    seen.observe(box.current!)
    return () => { gone = true; seen.disconnect(); drop() }
  }, [id])
  return <span className="pic" ref={box}>{url ? <img src={url} alt="" draggable={false} onError={() => setUrl('')} /> : children}</span>
}
