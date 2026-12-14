import iconv from 'iconv-lite'

/**
 * Text file encodings the file tools read and write back unchanged. GB18030 is a superset of
 * GBK/GB2312, the usual ANSI code page for source files on Chinese Windows.
 */
export type TextFileEncoding = 'utf8' | 'utf8-bom' | 'utf16le-bom' | 'gb18030'

export interface DecodedText {
  text: string
  /** Undefined when the bytes are neither valid UTF-8/UTF-16 nor clean GB18030. */
  encoding: TextFileEncoding | undefined
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])
const UTF16LE_BOM = Buffer.from([0xff, 0xfe])

const strictUtf8 = new TextDecoder('utf-8', { fatal: true })

function isValidUtf8(buf: Buffer): boolean {
  try {
    strictUtf8.decode(buf)
    return true
  } catch {
    return false
  }
}

/** Decodes file bytes, remembering the encoding so a later write can keep it. */
export function decodeTextBuffer(buf: Buffer): DecodedText {
  if (buf.length >= 3 && buf.subarray(0, 3).equals(UTF8_BOM)) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf8-bom' }
  }
  if (buf.length >= 2 && buf.subarray(0, 2).equals(UTF16LE_BOM)) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le-bom' }
  }
  if (isValidUtf8(buf)) {
    return { text: buf.toString('utf8'), encoding: 'utf8' }
  }
  const gb = iconv.decode(buf, 'gb18030')
  if (!gb.includes('�')) {
    return { text: gb, encoding: 'gb18030' }
  }
  return { text: buf.toString('utf8'), encoding: undefined }
}

export function encodeText(text: string, encoding: TextFileEncoding): Buffer {
  switch (encoding) {
    case 'utf8-bom':
      return Buffer.concat([UTF8_BOM, Buffer.from(text, 'utf8')])
    case 'utf16le-bom':
      return Buffer.concat([UTF16LE_BOM, Buffer.from(text, 'utf16le')])
    case 'gb18030':
      return iconv.encode(text, 'gb18030')
    default:
      return Buffer.from(text, 'utf8')
  }
}

export function describeEncoding(encoding: TextFileEncoding): string {
  switch (encoding) {
    case 'utf8-bom':
      return 'UTF-8 with BOM'
    case 'utf16le-bom':
      return 'UTF-16 LE'
    case 'gb18030':
      return 'GBK/GB18030'
    default:
      return 'UTF-8'
  }
}
