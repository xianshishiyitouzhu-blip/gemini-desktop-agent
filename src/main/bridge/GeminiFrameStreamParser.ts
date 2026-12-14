import type { TransportErrorCode } from '@shared/contracts/transport'

export interface RemoteGeneratedImageRef {
  url: string
  alt: string
  imageId: string
}

export interface ExtractedFrameDelta {
  cid?: string
  rid?: string
  rcid?: string
  contextToken?: string
  thinkingDelta: string
  textDelta: string
  /** The stable cumulative candidate at this exact point in a multi-frame packet. */
  textSnapshot?: string
  generatedImageRefs: RemoteGeneratedImageRef[]
  /** True when the decoded frame carried an actual model candidate block (`part[4][0]`) */
  hasCandidate?: boolean
  isCompleted: boolean
  isFinalChunk: boolean
  errorCode?: number
}

export interface ClassifiedGeminiError {
  code: TransportErrorCode
  message: string
  recoverable: boolean
}

interface StreamFrameBufferState {
  buffer: string
  expectedUnits: number | null
  payloadStart: number
  prefixStripped: boolean
}

const DEFAULT_STREAM_ID = '__default__'
const ARTIFACTS_RE = /https?:\/\/googleusercontent\.com\/(?:\w+\/)+\d+\n*/g
const CARD_CONTENT_RE = /^https?:\/\/googleusercontent\.com\/card_content\/\d+/
const CODE_EXEC_ARTIFACT_RE =
  /```(?:python|javascript|text)\?code_(?:reference|stdout)&code_event_index=\d+\n[\s\S]*?```\n?/g
const FLICKER_TAIL_RE = /\\+[`*_~][^\n]*$/

/**
 * Maps known upstream Google BardFrontendService / StreamGenerate numeric error codes
 * into standardized `TransportErrorCode` categories.
 */
export function classifyGeminiErrorCode(errorCode: number): ClassifiedGeminiError {
  switch (errorCode) {
    case 1016:
      return {
        code: 'AUTH_REQUIRED',
        message:
          'Google session cookies expired or unauthenticated (code 1016). Please sign in via the Live Drawer.',
        recoverable: false
      }
    case 1037:
      return {
        code: 'RATE_LIMITED',
        message:
          'Gemini model usage quota exceeded on this account (code 1037). Switching or cooling down account.',
        recoverable: true
      }
    case 1060:
      return {
        code: 'RATE_LIMITED',
        message:
          'Google temporarily rate-limited or restricted requests from this session/IP (code 1060).',
        recoverable: true
      }
    case 1013:
      return {
        code: 'NETWORK_ERROR',
        message: 'Transient Gemini upstream generation error (code 1013). Safe to retry.',
        recoverable: true
      }
    case 1050:
    case 1052:
      return {
        code: 'DOM_CHANGED',
        message: `Model header or conversation model consistency mismatch (code ${errorCode}). Requires fresh chat session.`,
        recoverable: true
      }
    default:
      return {
        code: 'NETWORK_ERROR',
        message: `Gemini upstream returned error code ${errorCode}.`,
        recoverable: true
      }
  }
}

/**
 * Incremental parser for Google's length-prefixed (`<utf16_units>\n<json>`) streaming RPC frames
 * across both classic `StreamGenerate` (`wrb.fr` envelopes) and `processSession` WebChannel streams.
 *
 * Isolates byte/frame framing buffers per `streamId` so concurrent WebChannel `processSession`
 * handshake POSTs (`ofs=0`, `ofs=1`) and long-polling downstream streams never corrupt each other's
 * UTF-16 length boundaries, while sharing turn-level candidate delta deduplication.
 */
export class GeminiFrameStreamParser {
  private readonly streamStates = new Map<string, StreamFrameBufferState>()
  private lastSentText = ''
  private lastSentThinking = ''
  private latestRawText = ''
  private latestRawThinking = ''
  private seenImageUrls = new Set<string>()

  public resetTurnState(): void {
    this.streamStates.clear()
    this.lastSentText = ''
    this.lastSentThinking = ''
    this.latestRawText = ''
    this.latestRawThinking = ''
    this.seenImageUrls.clear()
  }

  public getAccumulatedText(): string {
    return this.lastSentText
  }

  public getAccumulatedThinking(): string {
    return this.lastSentThinking
  }

  private getOrCreateStreamState(streamId: string): StreamFrameBufferState {
    let st = this.streamStates.get(streamId)
    if (!st) {
      st = {
        buffer: '',
        expectedUnits: null,
        payloadStart: 0,
        prefixStripped: false
      }
      this.streamStates.set(streamId, st)
    }
    return st
  }

  /**
   * Feeds a newly decoded UTF-8 text chunk from the network tap and returns all completed frame deltas.
   */
  public feed(chunk: string, streamId: string = DEFAULT_STREAM_ID): ExtractedFrameDelta[] {
    const st = this.getOrCreateStreamState(streamId)
    if (chunk) {
      st.buffer += chunk
    }

    if (!st.prefixStripped) {
      const xssiPrefix = ")]}'"
      if (st.buffer.length < xssiPrefix.length && xssiPrefix.startsWith(st.buffer)) {
        return []
      }
      if (st.buffer.startsWith(xssiPrefix)) {
        st.buffer = st.buffer.slice(xssiPrefix.length).trimStart()
      }
      st.prefixStripped = true
    }

    const deltas: ExtractedFrameDelta[] = []

    while (true) {
      if (st.expectedUnits === null) {
        const trimmed = st.buffer.trimStart()
        if (trimmed.length !== st.buffer.length) {
          st.buffer = trimmed
        }
        if (!st.buffer) break

        const match = /^(\d+)\n/.exec(st.buffer)
        if (!match) {
          // Fallback: if buffer starts directly with `[` and has a full line (e.g. NDJSON/WebChannel unwrapped)
          const nlIdx = st.buffer.indexOf('\n')
          if (st.buffer.startsWith('[') && nlIdx > 0) {
            const rawLine = st.buffer.slice(0, nlIdx).trim()
            st.buffer = st.buffer.slice(nlIdx + 1)
            this.parseFrameJsonString(rawLine, deltas)
            continue
          }
          break
        }

        st.expectedUnits = Number.parseInt(match[1]!, 10)
        // Store length of the digit prefix; classic StreamGenerate includes the `\n` in expectedUnits
        // while WebChannel processSession counts UTF-16 units starting AFTER the `\n`.
        st.payloadStart = match[1]!.length
      }

      const endPosClassic = st.payloadStart + st.expectedUnits
      if (st.buffer.length < endPosClassic) {
        break // Incomplete frame; wait for next network chunk on this streamId without rescanning
      }

      const candidateClassic = st.buffer.slice(st.payloadStart, endPosClassic).trim()
      if (isCompleteJsonArrayString(candidateClassic)) {
        st.buffer = st.buffer.slice(endPosClassic)
        st.expectedUnits = null
        st.payloadStart = 0
        if (candidateClassic) {
          this.parseFrameJsonString(candidateClassic, deltas)
        }
        continue
      }

      // WebChannel processSession framing: count begins right after the `\n` (payloadStart + 1)
      const endPosWebChannel = st.payloadStart + 1 + st.expectedUnits
      if (st.buffer.length < endPosWebChannel) {
        break // Need 1 more char (e.g. closing `]`) from next chunk
      }

      const candidateWebChannel = st.buffer.slice(st.payloadStart + 1, endPosWebChannel).trim()
      st.buffer = st.buffer.slice(endPosWebChannel)
      st.expectedUnits = null
      st.payloadStart = 0

      if (!candidateWebChannel) continue
      this.parseFrameJsonString(candidateWebChannel, deltas)
    }

    return deltas
  }

  /**
   * Flushes any trailing complete JSON object left in a stream's buffer when that HTTP stream closes.
   */
  public flush(streamId: string = DEFAULT_STREAM_ID): ExtractedFrameDelta[] {
    const st = this.streamStates.get(streamId)
    if (!st) return []

    const out = this.feed('', streamId)
    const tail = st.buffer.trim()
    if (tail) {
      const payloadCandidate =
        st.expectedUnits !== null ? st.buffer.slice(st.payloadStart).trim() : tail
      if (payloadCandidate) {
        this.parseFrameJsonString(payloadCandidate, out)
      }
    }
    this.streamStates.delete(streamId)
    return out
  }

  /**
   * Releases any held-back trailing markdown fence (e.g. `\n\`\`\``) when a turn ends without an
   * explicit `isCompleted === true` flag on the final wire frame.
   */
  public finalizeStreamTail(): { thinkingDelta: string; textDelta: string } {
    let thinkingDelta = ''
    let textDelta = ''

    if (
      this.latestRawThinking.length > this.lastSentThinking.length &&
      this.latestRawThinking.startsWith(this.lastSentThinking)
    ) {
      thinkingDelta = this.latestRawThinking.slice(this.lastSentThinking.length)
      this.lastSentThinking = this.latestRawThinking
    }

    if (
      this.latestRawText.length > this.lastSentText.length &&
      this.latestRawText.startsWith(this.lastSentText)
    ) {
      textDelta = this.latestRawText.slice(this.lastSentText.length)
      this.lastSentText = this.latestRawText
    }

    return { thinkingDelta, textDelta }
  }

  private parseFrameJsonString(rawFrame: string, out: ExtractedFrameDelta[]): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawFrame)
    } catch {
      return
    }

    if (!Array.isArray(parsed)) return

    for (const item of parsed) {
      if (!Array.isArray(item)) continue

      // Case 1: Classic `StreamGenerate` envelope: `["wrb.fr", null, "<innerJson>", ...]`
      if (item[0] === 'wrb.fr' || typeof item[2] === 'string' || Array.isArray(item[5])) {
        const delta = this.extractFromWrbRow(item)
        if (delta) out.push(delta)
        continue
      }

      // Case 2: WebChannel `processSession` frame item: `[frameId, payloadArrayOrStatusObj]`
      if (typeof item[0] === 'number' && item.length >= 2) {
        const wcPayload = item[1]
        if (Array.isArray(wcPayload)) {
          // 2a. WebChannel wrapping a single `wrb.fr` envelope: `[frameId, ["wrb.fr", null, "<innerJson>"]]`
          if (
            wcPayload[0] === 'wrb.fr' ||
            (typeof wcPayload[2] === 'string' && wcPayload[2].length >= 4) ||
            Array.isArray(wcPayload[5])
          ) {
            const delta = this.extractFromWrbRow(wcPayload)
            if (delta) out.push(delta)
            continue
          }

          // 2b. WebChannel wrapping an array of `wrb.fr` envelopes: `[frameId, [["wrb.fr", ...], ...]]`
          if (
            Array.isArray(wcPayload[0]) &&
            (wcPayload[0][0] === 'wrb.fr' || typeof wcPayload[0][2] === 'string')
          ) {
            for (const subRow of wcPayload) {
              if (Array.isArray(subRow)) {
                const delta = this.extractFromWrbRow(subRow)
                if (delta) out.push(delta)
              }
            }
            continue
          }

          // 2c. Gemini 4 WebChannel Base64-encoded Protobuf frame: `[frameId, ["<base64>"]]`
          if (
            wcPayload.length === 1 &&
            typeof wcPayload[0] === 'string' &&
            wcPayload[0].length >= 8 &&
            wcPayload[0] !== 'noop' &&
            wcPayload[0] !== 'close'
          ) {
            const protoDelta = this.extractFromWebChannelProtobuf(wcPayload[0])
            if (protoDelta) out.push(protoDelta)
            continue
          }

          // 2d. Direct decoded candidate payload array inside WebChannel frame
          const delta = this.extractFromDecodedPart(wcPayload)
          if (delta) out.push(delta)
        } else if (wcPayload && typeof wcPayload === 'object') {
          const sm = (wcPayload as Record<string, unknown>).__sm__ as
            | Record<string, unknown>
            | undefined
          if (sm && typeof sm.status === 'number' && sm.status >= 400) {
            out.push({
              thinkingDelta: '',
              textDelta: '',
              generatedImageRefs: [],
              hasCandidate: false,
              isCompleted: false,
              isFinalChunk: true,
              errorCode:
                sm.status === 401 || sm.status === 403 || sm.status === 16
                  ? 1016
                  : sm.status === 429 || sm.status === 8
                    ? 1037
                    : 1060
            })
          }
        }
      }
    }
  }

  private extractFromWrbRow(row: unknown[]): ExtractedFrameDelta | null {
    // Check upstream error code at `row[5][2][0][1][0]`
    const errCode = getNested(row, [5, 2, 0, 1, 0])
    if (typeof errCode === 'number') {
      return {
        thinkingDelta: '',
        textDelta: '',
        generatedImageRefs: [],
        hasCandidate: false,
        isCompleted: false,
        isFinalChunk: true,
        errorCode: errCode
      }
    }

    const innerJsonStr = row[2]
    if (typeof innerJsonStr !== 'string' || innerJsonStr.length < 4) {
      return null
    }

    let part: unknown
    try {
      part = JSON.parse(innerJsonStr)
    } catch {
      return null
    }
    if (!Array.isArray(part)) return null

    return this.extractFromDecodedPart(part)
  }

  private extractFromDecodedPart(part: unknown[]): ExtractedFrameDelta | null {
    const cidVal = getNested(part, [1, 0])
    const ridVal = getNested(part, [1, 1])
    const cid = typeof cidVal === 'string' && cidVal.length > 0 ? cidVal : undefined
    const rid = typeof ridVal === 'string' && ridVal.length > 0 ? ridVal : undefined

    // Guard against WebChannel control frames like `["c", "SID_...", null, 8]` or `["noop"]`
    if (typeof part[0] === 'string' && (part[0] === 'c' || part[0] === 'noop' || part[0] === 'close')) {
      return null
    }

    const tok25 = part[25]
    const tok26 = part[26]
    const contextToken =
      typeof tok25 === 'string' ? tok25 : typeof tok26 === 'string' ? tok26 : undefined
    const isFinalChunk = typeof tok25 === 'string'

    const candidates = part[4]
    if (!Array.isArray(candidates) || candidates.length === 0) {
      if ((cid && cid.startsWith('c_')) || isFinalChunk) {
        return {
          cid,
          rid,
          contextToken,
          thinkingDelta: '',
          textDelta: '',
          generatedImageRefs: [],
          hasCandidate: false,
          isCompleted: false,
          isFinalChunk
        }
      }
      return null
    }

    const cand = candidates[0]
    if (!Array.isArray(cand)) return null

    const rcid = typeof cand[0] === 'string' ? cand[0] : undefined
    const indicator = getNested(cand, [8, 0])
    const isCompleted = indicator === 2

    let rawText =
      typeof getNested(cand, [1, 0]) === 'string' ? (getNested(cand, [1, 0]) as string) : ''
    if (CARD_CONTENT_RE.test(rawText)) {
      const cardFallback = getNested(cand, [22, 0])
      if (typeof cardFallback === 'string' && cardFallback.length > 0) {
        rawText = cardFallback
      }
    }
    rawText = rawText.replace(CODE_EXEC_ARTIFACT_RE, '').replace(ARTIFACTS_RE, '')

    const rawThinkingVal = getNested(cand, [37, 0, 0])
    const rawThinking = typeof rawThinkingVal === 'string' ? rawThinkingVal : ''

    const generatedImageRefs = this.extractGeneratedImagesFromCandidate(cand)

    return this.buildCandidateDelta({
      cid,
      rid,
      rcid,
      contextToken,
      rawText,
      rawThinking,
      generatedImageRefs,
      isCompleted,
      isFinalChunk
    })
  }

  /**
   * Decodes a Gemini 4 `processSession` Base64-encoded binary Protobuf frame.
   *
   * Wire layout (1-based Protobuf field tags mirror JSPB 0-based indices + 1):
   * - Outer envelope: `f2 -> f7 -> f1` (`f1`: envelope done flag `1`, `f4 -> f4`: response `part`)
   * - `part.f2`: `{ f1: cid ("c_..."), f2: rid ("r_...") }`
   * - `part.f5`: repeated candidate `{ f1: rcid ("rc_..."), f2: { f1: markdownText }, f9: { f1: status (1=streaming, 2=done) }, f13: richBlock, f23: { f1: cardFallback }, f38: thinking }`
   * - `part.f26`: final `contextToken` string
   */
  private extractFromWebChannelProtobuf(base64Payload: string): ExtractedFrameDelta | null {
    const normalized = base64Payload.replace(/-/g, '+').replace(/_/g, '/')
    if (!/^[A-Za-z0-9+/=]+$/.test(normalized)) return null

    let rawBytes: Uint8Array
    try {
      rawBytes = Buffer.from(normalized, 'base64')
    } catch {
      return null
    }
    if (rawBytes.length < 6) return null

    const root = decodeProtobufFields(rawBytes)
    if (!root) return null

    let envelopeDoneFlag = 0
    let partMsg: ProtoFieldMap | null = null

    // Fast path: standard `processSession` envelope `f2 -> f7 -> f1 -> f4 -> f4`
    const f2 = protoGetFirstMsg(root, 2)
    const f7 = f2 ? protoGetFirstMsg(f2, 7) : null
    const f1 = f7 ? protoGetFirstMsg(f7, 1) : null
    if (f1) {
      envelopeDoneFlag = protoGetFirstVarint(f1, 1) ?? 0
      const f4Outer = protoGetFirstMsg(f1, 4)
      const f4Inner = f4Outer ? protoGetFirstMsg(f4Outer, 4) : null
      if (f4Inner) {
        partMsg = f4Inner
      }
    }

    // Resilient fallback if outer envelope nesting shifts slightly
    if (!partMsg) {
      partMsg = findResponsePartMessage(root, 0)
    }
    if (!partMsg) return null

    // Extract cid / rid from `part.f2` (`part[1]` in JSPB)
    const idPair = protoGetFirstMsg(partMsg, 2)
    const cidStr = idPair ? protoGetFirstUtf8(idPair, 1) : undefined
    const ridStr = idPair ? protoGetFirstUtf8(idPair, 2) : undefined
    const cid = cidStr && cidStr.length > 0 ? cidStr : undefined
    const rid = ridStr && ridStr.length > 0 ? ridStr : undefined

    // Extract context token from `part.f26` (`part[25]` in JSPB)
    const tok26 = protoGetFirstUtf8(partMsg, 26)
    const contextToken = tok26 && tok26.length >= 8 ? tok26 : undefined
    const isFinalChunk = Boolean(contextToken)

    // Extract candidate list from `part.f5` (`part[4]` in JSPB)
    const candidates = protoGetAllMsgs(partMsg, 5)
    if (candidates.length === 0) {
      if ((cid && cid.startsWith('c_')) || isFinalChunk) {
        return {
          cid,
          rid,
          contextToken,
          thinkingDelta: '',
          textDelta: '',
          generatedImageRefs: [],
          hasCandidate: false,
          isCompleted: false,
          isFinalChunk
        }
      }
      return null
    }

    const cand = candidates[0]!
    const rcid = protoGetFirstUtf8(cand, 1)

    // Indicator at `cand.f9.f1` (`cand[8][0]` in JSPB): 2 means generation completed
    const statusMsg = protoGetFirstMsg(cand, 9)
    const indicator = statusMsg ? protoGetFirstVarint(statusMsg, 1) : undefined
    const isCompleted = indicator === 2 || envelopeDoneFlag === 1

    // Text parts at `cand.f2.f1` (`cand[1][0]` in JSPB)
    let rawText = ''
    const textContainers = protoGetAllMsgs(cand, 2)
    for (const tc of textContainers) {
      const strs = protoGetAllUtf8(tc, 1)
      if (strs.length > 0) {
        rawText += strs.join('')
      }
    }
    if (CARD_CONTENT_RE.test(rawText)) {
      const cardMsg = protoGetFirstMsg(cand, 23)
      const cardFallback = cardMsg ? protoGetFirstUtf8(cardMsg, 1) : undefined
      if (cardFallback) {
        rawText = cardFallback
      }
    }
    rawText = rawText.replace(CODE_EXEC_ARTIFACT_RE, '').replace(ARTIFACTS_RE, '')

    // Deep Thinking text at `cand.f38` (`cand[37][0][0]` in JSPB)
    const rawThinking = extractThinkingFromProtoCandidate(cand)

    // Generated images at `cand.f13.f8` (`cand[12][7]` in JSPB)
    const generatedImageRefs = this.extractGeneratedImagesFromProtoCandidate(cand)

    return this.buildCandidateDelta({
      cid,
      rid,
      rcid,
      contextToken,
      rawText,
      rawThinking,
      generatedImageRefs,
      isCompleted,
      isFinalChunk
    })
  }

  private buildCandidateDelta(params: {
    cid?: string
    rid?: string
    rcid?: string
    contextToken?: string
    rawText: string
    rawThinking: string
    generatedImageRefs: RemoteGeneratedImageRef[]
    isCompleted: boolean
    isFinalChunk: boolean
  }): ExtractedFrameDelta | null {
    const {
      cid,
      rid,
      rcid,
      contextToken,
      rawText,
      rawThinking,
      generatedImageRefs,
      isCompleted,
      isFinalChunk
    } = params

    if (rawText) this.latestRawText = rawText
    if (rawThinking) this.latestRawThinking = rawThinking

    const [textDelta, nextCleanText] = this.computeStableDelta(
      rawText,
      this.lastSentText,
      isCompleted || isFinalChunk
    )
    const [thinkingDelta, nextCleanThinking] = this.computeStableDelta(
      rawThinking,
      this.lastSentThinking,
      isCompleted || isFinalChunk
    )

    const changed = nextCleanText !== this.lastSentText
    this.lastSentText = nextCleanText
    this.lastSentThinking = nextCleanThinking

    if (
      !cid &&
      !rid &&
      !rcid &&
      !changed &&
      !thinkingDelta &&
      generatedImageRefs.length === 0 &&
      !isCompleted &&
      !isFinalChunk
    ) {
      return null
    }

    return {
      cid,
      rid,
      rcid,
      contextToken,
      thinkingDelta,
      textDelta,
      ...(changed ? { textSnapshot: nextCleanText } : {}),
      generatedImageRefs,
      hasCandidate: true,
      isCompleted,
      isFinalChunk
    }
  }

  private extractGeneratedImagesFromProtoCandidate(cand: ProtoFieldMap): RemoteGeneratedImageRef[] {
    const richBlock = protoGetFirstMsg(cand, 13)
    if (!richBlock) return []
    const genContainer = protoGetFirstMsg(richBlock, 8)
    if (!genContainer) return []

    const refs: RemoteGeneratedImageRef[] = []
    const urls = collectProtoUrls(genContainer, 0)
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i]!
      if (
        url.includes('googleusercontent.com') &&
        !url.includes('fonts.gstatic.com') &&
        !this.seenImageUrls.has(url)
      ) {
        this.seenImageUrls.add(url)
        refs.push({
          url,
          alt: '',
          imageId: `gen_img_${i}`
        })
      }
    }
    return refs
  }

  private extractGeneratedImagesFromCandidate(cand: unknown[]): RemoteGeneratedImageRef[] {
    const richBlock = cand[12]
    if (!Array.isArray(richBlock) || richBlock.length === 0) return []

    // Field 7 holds generated images either at positional slot [7] or sparse bundle key "8"
    let genContainer: unknown = richBlock[7]
    if (
      genContainer === undefined ||
      genContainer === null ||
      (typeof genContainer === 'object' && !Array.isArray(genContainer))
    ) {
      const lastSlot = richBlock[richBlock.length - 1]
      if (lastSlot && typeof lastSlot === 'object' && !Array.isArray(lastSlot)) {
        genContainer = (lastSlot as Record<string, unknown>)['8']
      }
    }

    const list = getNested(genContainer, [0])
    if (!Array.isArray(list)) return []

    const refs: RemoteGeneratedImageRef[] = []
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      const url = getNested(item, [0, 3, 3])
      if (typeof url === 'string' && url.startsWith('http') && !this.seenImageUrls.has(url)) {
        this.seenImageUrls.add(url)
        const altVal = getNested(item, [0, 3, 2])
        const idVal = getNested(item, [1, 0])
        refs.push({
          url,
          alt: typeof altVal === 'string' ? altVal : '',
          imageId: typeof idVal === 'string' ? idVal : `gen_img_${i}`
        })
      }
    }
    return refs
  }

  private computeStableDelta(
    rawFull: string,
    prevSent: string,
    isFinal: boolean
  ): [string, string] {
    if (!rawFull) return ['', prevSent]

    let clean = rawFull
    if (!isFinal) {
      if (clean.endsWith('\n```')) {
        clean = clean.slice(0, -4)
      }
      clean = clean.replace(FLICKER_TAIL_RE, '')
    }

    if (clean.startsWith(prevSent)) {
      return [clean.slice(prevSent.length), clean]
    }

    // Handle mid-stream Markdown escaping drift cleanly by aligning longest shared prefix
    const maxCheck = Math.min(prevSent.length, clean.length)
    let shared = 0
    while (shared < maxCheck && prevSent[shared] === clean[shared]) {
      shared++
    }
    return [clean.slice(shared), clean]
  }
}

function getNested(root: unknown, path: Array<number | string>): unknown {
  let curr: unknown = root
  for (const key of path) {
    if (curr === null || curr === undefined) return undefined
    if (typeof key === 'number') {
      if (!Array.isArray(curr) || key < 0 || key >= curr.length) return undefined
      curr = curr[key]
    } else {
      if (typeof curr !== 'object' || Array.isArray(curr)) return undefined
      curr = (curr as Record<string, unknown>)[key]
    }
  }
  return curr
}

function isCompleteJsonArrayString(raw: string): boolean {
  if (!raw || raw[0] !== '[' || raw[raw.length - 1] !== ']') return false
  try {
    return Array.isArray(JSON.parse(raw))
  } catch {
    return false
  }
}

// ---------------- Lightweight Zero-Dependency Protobuf Wire Decoder ----------------

interface ProtoFieldEntry {
  wireType: number
  varint?: number
  bytes?: Uint8Array
}

type ProtoFieldMap = Map<number, ProtoFieldEntry[]>

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function readProtoVarint(buf: Uint8Array, start: number): [number | null, number] {
  let val = 0n
  let shift = 0n
  let pos = start
  while (pos < buf.length) {
    const b = buf[pos++]!
    val |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) {
      return [Number(val), pos]
    }
    shift += 7n
    if (shift > 63n) return [null, buf.length]
  }
  return [null, pos]
}

function decodeProtobufFields(buf: Uint8Array): ProtoFieldMap | null {
  const map: ProtoFieldMap = new Map()
  let pos = 0
  while (pos < buf.length) {
    const [tag, p1] = readProtoVarint(buf, pos)
    if (tag === null || tag <= 0) return null
    pos = p1
    const fieldNum = tag >>> 3
    const wireType = tag & 7
    if (fieldNum <= 0) return null

    let entry: ProtoFieldEntry
    if (wireType === 0) {
      const [v, p2] = readProtoVarint(buf, pos)
      if (v === null) return null
      pos = p2
      entry = { wireType: 0, varint: v }
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) return null
      pos += 8
      entry = { wireType: 1 }
    } else if (wireType === 2) {
      const [len, p2] = readProtoVarint(buf, pos)
      if (len === null || len < 0 || p2 + len > buf.length) return null
      const slice = buf.subarray(p2, p2 + len)
      pos = p2 + len
      entry = { wireType: 2, bytes: slice }
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) return null
      pos += 4
      entry = { wireType: 5 }
    } else {
      return null
    }

    const list = map.get(fieldNum)
    if (list) list.push(entry)
    else map.set(fieldNum, [entry])
  }
  return map
}

function tryDecodeUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return ''
  try {
    const str = UTF8_DECODER.decode(bytes)
    // Reject binary blobs containing ASCII control characters (except \t, \n, \r)
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i)
      if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
        return undefined
      }
    }
    return str
  } catch {
    return undefined
  }
}

function protoGetFirstVarint(map: ProtoFieldMap, fieldNum: number): number | undefined {
  const entries = map.get(fieldNum)
  if (!entries) return undefined
  for (const e of entries) {
    if (e.wireType === 0 && e.varint !== undefined) return e.varint
  }
  return undefined
}

function protoGetFirstMsg(map: ProtoFieldMap, fieldNum: number): ProtoFieldMap | null {
  const entries = map.get(fieldNum)
  if (!entries) return null
  for (const e of entries) {
    if (e.wireType === 2 && e.bytes && e.bytes.length > 0) {
      const decoded = decodeProtobufFields(e.bytes)
      if (decoded) return decoded
    }
  }
  return null
}

function protoGetAllMsgs(map: ProtoFieldMap, fieldNum: number): ProtoFieldMap[] {
  const entries = map.get(fieldNum)
  if (!entries) return []
  const out: ProtoFieldMap[] = []
  for (const e of entries) {
    if (e.wireType === 2 && e.bytes && e.bytes.length > 0) {
      const decoded = decodeProtobufFields(e.bytes)
      if (decoded) out.push(decoded)
    }
  }
  return out
}

function protoGetFirstUtf8(map: ProtoFieldMap, fieldNum: number): string | undefined {
  const entries = map.get(fieldNum)
  if (!entries) return undefined
  for (const e of entries) {
    if (e.wireType === 2 && e.bytes && e.bytes.length > 0) {
      const str = tryDecodeUtf8(e.bytes)
      if (str !== undefined) return str
    }
  }
  return undefined
}

function protoGetAllUtf8(map: ProtoFieldMap, fieldNum: number): string[] {
  const entries = map.get(fieldNum)
  if (!entries) return []
  const out: string[] = []
  for (const e of entries) {
    if (e.wireType === 2 && e.bytes && e.bytes.length > 0) {
      const str = tryDecodeUtf8(e.bytes)
      if (str !== undefined) out.push(str)
    }
  }
  return out
}

function findResponsePartMessage(map: ProtoFieldMap, depth: number): ProtoFieldMap | null {
  if (depth > 6) return null
  const idPair = protoGetFirstMsg(map, 2)
  const cid = idPair ? protoGetFirstUtf8(idPair, 1) : undefined
  if (cid && cid.startsWith('c_')) return map

  const cands = protoGetAllMsgs(map, 5)
  if (cands.length > 0) {
    const rcid = protoGetFirstUtf8(cands[0]!, 1)
    if (rcid && rcid.startsWith('rc_')) return map
  }

  for (const [, entries] of map) {
    for (const e of entries) {
      if (e.wireType === 2 && e.bytes && e.bytes.length > 4) {
        const sub = decodeProtobufFields(e.bytes)
        if (sub) {
          const found = findResponsePartMessage(sub, depth + 1)
          if (found) return found
        }
      }
    }
  }
  return null
}

function extractThinkingFromProtoCandidate(cand: ProtoFieldMap): string {
  const f38Entries = cand.get(38)
  if (!f38Entries || f38Entries.length === 0) return ''

  const chunks: string[] = []
  for (const e of f38Entries) {
    if (e.wireType !== 2 || !e.bytes || e.bytes.length === 0) continue

    // Primary layout mirroring JSPB `cand[37][0][0]`: `f38 -> f1 -> f1` (or `f38 -> f1` string)
    const msg38 = decodeProtobufFields(e.bytes)
    if (msg38) {
      const sub1Msgs = protoGetAllMsgs(msg38, 1)
      if (sub1Msgs.length > 0) {
        for (const sub of sub1Msgs) {
          const nested = protoGetAllUtf8(sub, 1)
          for (const s of nested) {
            if (s.trim().length > 0) chunks.push(s)
          }
        }
      }
      if (chunks.length === 0) {
        const direct1 = protoGetAllUtf8(msg38, 1)
        for (const s of direct1) {
          if (s.trim().length > 0) chunks.push(s)
        }
      }
      continue
    }

    const rawDirect = tryDecodeUtf8(e.bytes)
    if (rawDirect && rawDirect.trim().length > 0) {
      chunks.push(rawDirect)
    }
  }

  return chunks.join('\n')
}

function collectProtoUrls(map: ProtoFieldMap, depth: number): string[] {
  if (depth > 6) return []
  const urls: string[] = []
  for (const [, entries] of map) {
    for (const e of entries) {
      if (e.wireType !== 2 || !e.bytes || e.bytes.length < 8) continue
      const str = tryDecodeUtf8(e.bytes)
      if (str && (str.startsWith('https://') || str.startsWith('http://'))) {
        urls.push(str)
      } else {
        const sub = decodeProtobufFields(e.bytes)
        if (sub) {
          urls.push(...collectProtoUrls(sub, depth + 1))
        }
      }
    }
  }
  return urls
}
