/**
 * Joins PNG frames of one size into an animated PNG (APNG): Chromium, and so the app's own
 * windows, play it like a short video. Frames must share width, height, bit depth and colour type.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export interface PngChunk {
  type: string
  data: Buffer
}

export function readPngChunks(png: Buffer): PngChunk[] {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Not a PNG file')
  const chunks: PngChunk[] = []
  let off = 8
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off)
    const type = png.toString('latin1', off + 4, off + 8)
    if (off + 12 + len > png.length) throw new Error('Truncated PNG chunk')
    chunks.push({ type, data: png.subarray(off + 8, off + 8 + len) })
    off += 12 + len
    if (type === 'IEND') break
  }
  return chunks
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

export interface ApngFrame {
  png: Buffer
  /** How long the frame stays, milliseconds */
  delayMs: number
}

export function buildApng(frames: ApngFrame[], loops = 0): Buffer {
  if (frames.length === 0) throw new Error('No frames to join')
  const parsed = frames.map((f) => readPngChunks(f.png))
  const ihdr = parsed[0]!.find((c) => c.type === 'IHDR')
  if (!ihdr) throw new Error('PNG without IHDR')
  const width = ihdr.data.readUInt32BE(0)
  const height = ihdr.data.readUInt32BE(4)
  for (const chunks of parsed) {
    const h = chunks.find((c) => c.type === 'IHDR')
    if (!h || !h.data.equals(ihdr.data)) throw new Error('All frames must have the same size and format')
  }

  const out: Buffer[] = [PNG_SIGNATURE, pngChunk('IHDR', ihdr.data)]
  const actl = Buffer.alloc(8)
  actl.writeUInt32BE(frames.length, 0)
  actl.writeUInt32BE(loops, 4)
  out.push(pngChunk('acTL', actl))
  // Palette and colour chunks of the first frame (before its image data) apply to all frames
  for (const c of parsed[0]!) {
    if (c.type === 'IDAT') break
    if (c.type !== 'IHDR') out.push(pngChunk(c.type, c.data))
  }

  let seq = 0
  frames.forEach((frame, i) => {
    const fctl = Buffer.alloc(26)
    fctl.writeUInt32BE(seq++, 0)
    fctl.writeUInt32BE(width, 4)
    fctl.writeUInt32BE(height, 8)
    fctl.writeUInt32BE(0, 12)
    fctl.writeUInt32BE(0, 16)
    fctl.writeUInt16BE(Math.max(1, Math.min(65535, Math.round(frame.delayMs))), 20)
    fctl.writeUInt16BE(1000, 22)
    fctl.writeUInt8(0, 24) // dispose: none
    fctl.writeUInt8(0, 25) // blend: source
    out.push(pngChunk('fcTL', fctl))
    for (const c of parsed[i]!) {
      if (c.type !== 'IDAT') continue
      if (i === 0) {
        out.push(pngChunk('IDAT', c.data))
      } else {
        const seqBuf = Buffer.alloc(4)
        seqBuf.writeUInt32BE(seq++, 0)
        out.push(pngChunk('fdAT', Buffer.concat([seqBuf, c.data])))
      }
    }
  })
  out.push(pngChunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(out)
}
