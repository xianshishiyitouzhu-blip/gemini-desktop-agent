import { describe, expect, it, vi } from 'vitest'
import { createGeminiBridgeSuite } from '@main/bridge'
import type { PreloadCommandResponse, WebTapStreamEventPayload } from '@main/bridge/webTapProtocol'
import type { RawStreamChunk } from '@shared/contracts/transport'
import {
  chooseComposer, composerButtonIntent, extractChatIdFromUrl, guardSubmissionFailure, joinComposerParagraphs,
  isGeminiFailureMessage, isGeminiNonAnswer, matchesPostedPrompt,
  matchesComposerTarget, plainPromptBlocks, requireBlankDraft, requireIntactPrompt, submitOnce
} from '@shared/composerGuard'

const app = 'https://gemini.google.com/app'
const sleep = async () => {}

describe('Live Web composer ownership and delivery', () => {
  it('separates a complete generic answer from an error, quote or detailed explanation', () => {
    const generic = "I’m having a hard time fulfilling your request. Can I help you with something else instead?"
    expect(isGeminiNonAnswer(generic)).toBe(true)
    expect(isGeminiFailureMessage(generic)).toBe(false)
    expect(isGeminiNonAnswer('我是一个文本 AI，这超出了我的能力范围。')).toBe(true)
    expect(isGeminiNonAnswer('> ' + generic)).toBe(false)
    expect(isGeminiNonAnswer(generic + ' For instance, here is the result: 43.')).toBe(false)
    expect(isGeminiNonAnswer('我只是一个语言模型，但可以解答。答案是东京。')).toBe(false)
    expect(isGeminiNonAnswer('I encountered an error doing what you asked. Could you try again?')).toBe(false)
  })
  it('recognizes only an exact page failure and matches the posted prompt without trusting a prefix', () => {
    const failure = 'I encountered an error doing what you asked. Could you try again?'
    expect(isGeminiFailureMessage(failure)).toBe(true)
    expect(isGeminiFailureMessage('I seem to be encountering an error.\nCan I try something else for you?')).toBe(true)
    expect(isGeminiFailureMessage('I seem to be encountering an error. Can I try something else for you? More detail: ...')).toBe(false)
    expect(isGeminiFailureMessage('我是一个文本 AI，这超出了我的能力范围。')).toBe(false)
    expect(isGeminiFailureMessage('Quote: ' + failure)).toBe(false)
    expect(matchesPostedPrompt('foo\nbar', 'foo bar')).toBe(true)
    expect(matchesPostedPrompt('foo', 'foo bar')).toBe(false)
    expect(matchesPostedPrompt('', '')).toBe(false)
  })
  it('keeps the full 377-line Quill prompt as literal paragraphs, including fenced markup and blank lines', () => {
    type Block = { tag: string; textContent: string; children: Block[]; append: (n: Block) => void }
    const block = (tag: string): Block => ({
      tag, textContent: '', children: [], append(n) { this.children.push(n) }
    })
    const doc = { createElement: block, createDocumentFragment: () => block('fragment') }
    const lines = Array.from({ length: 377 }, (_, i) =>
      ['  indented  ', '', '```xml', '<ag:call> & <img src="x">', '```', '中文\t' + i][i % 6]!)
    const text = lines.join('\r\n')
    const fragment = plainPromptBlocks(doc as unknown as Document, text) as unknown as Block
    expect(fragment.children).toHaveLength(377)
    expect(fragment.children.every(n => n.tag === 'p' && n.children.every(c => c.tag === 'br'))).toBe(true)
    expect(fragment.children[1]!.children[0]!.tag).toBe('br')
    const readback = joinComposerParagraphs(fragment.children.map(n => n.textContent || '\n'))
    expect(readback).toBe(lines.join('\n'))
    expect(() => requireIntactPrompt(readback, text)).not.toThrow()
    expect(() => requireIntactPrompt(readback.replace('<ag:call>', ''), text)).toThrow('COMPOSER_CHANGED')
  })

  it('reports mismatched line layout without echoing private content', () => {
    const check = () => requireIntactPrompt('abc\n\nprivate', 'abc\nsensitive')
    expect(check).toThrow(/COMPOSER_CHANGED:.*首处差异 4：字符→换行/)
    expect(check).not.toThrow(/private|sensitive/)
  })

  it('reads the send label and tooltip separately, giving a stop state priority', () => {
    expect(composerButtonIntent('Send', 'Send')).toBe('send')
    expect(composerButtonIntent('发送消息（Enter）', 'Send message')).toBe('send')
    expect(composerButtonIntent('Send', '停止生成')).toBe('stop')
    expect(composerButtonIntent('Stop', 'Stop')).toBe('stop')
    expect(composerButtonIntent(null, 'Send feedback')).toBeUndefined()
  })

  it('extracts only an exact same-origin pathname CID, ignoring queries, hashes and reserved paths', () => {
    for (const url of [app + '?next=/app/otherchat', app + '#/app/otherchat',
      app + '/settings', app + '/otherchat/more', 'https://example.com/app/otherchat']) {
      expect(extractChatIdFromUrl(url)).toBeUndefined()
    }
    expect(extractChatIdFromUrl('https://gemini.google.com/u/2/app/abcdef/?next=/app/otherchat')).toBe('abcdef')
    expect(matchesComposerTarget(app + '/abcdef', { geminiChatId: 'c_abcdef' })).toBe(true)
  })

  it('distinguishes an unmounted login editor from conflicting candidates', () => {
    expect(chooseComposer([], true)).toBeNull()
    expect(chooseComposer(['editor'], true)).toBe('editor')
    expect(() => chooseComposer(['one', 'two'], true)).toThrow('COMPOSER_CHANGED')
    expect(chooseComposer(['one', 'two'], false)).toBeNull()
  })

  it('preserves Lexical empty paragraphs and only allows the current upload count', () => {
    expect(joinComposerParagraphs(['a', '\n', '', '  b'])).toBe('a\n\n\n  b')
    expect(() => requireBlankDraft('', false, 1)).toThrow('DRAFT_PRESENT')
    expect(() => requireBlankDraft('', false, 2, 1)).toThrow('DRAFT_PRESENT')
    expect(() => requireBlankDraft('', false, 1, 1)).not.toThrow()
  })
  it('matches the exact Google chat, not a prefix, query parameter or another origin', () => {
    const target = { geminiChatId: 'abcdef' }
    expect(matchesComposerTarget(app + '/abcdef/?x=1', target)).toBe(true)
    expect(matchesComposerTarget('https://gemini.google.com/u/0/app/abcdef', target)).toBe(true)
    expect(matchesComposerTarget(app + '/abcdef123', target)).toBe(false)
    expect(matchesComposerTarget(app + '?next=/app/abcdef', target)).toBe(false)
    expect(matchesComposerTarget('https://example.com/app/abcdef', target)).toBe(false)
    expect(matchesComposerTarget(app + '/abcdef', {})).toBe(false)
    expect(matchesComposerTarget(app, {})).toBe(true)
    expect(matchesComposerTarget('https://gemini.google.com/gems/view/xyz', { gemId: 'xyz' })).toBe(true)
  })

  it('rejects existing drafts and embedded chips without echoing them into the error', () => {
    expect(() => requireBlankDraft('unsent note', false)).toThrow(/^DRAFT_PRESENT:(?!.*unsent note)/)
    expect(() => requireBlankDraft('', true)).toThrow('DRAFT_PRESENT')
    expect(() => requireBlankDraft('\u200b\n', false)).not.toThrow()
  })

  it('never dispatches truncated or edited prompts and accepts CRLF/DOM line endings', async () => {
    const dispatch = vi.fn()
    for (const text of ['abc', 'abc\ndef and draft', '']) {
      await expect(submitOnce({ dispatch, sleep, acknowledged: () => true,
        verify: () => requireIntactPrompt(text, 'abc\r\ndef')
      })).rejects.toThrow('COMPOSER_CHANGED')
    }
    expect(dispatch).not.toHaveBeenCalled()
    expect(() => requireIntactPrompt('abc\ndef\n', 'abc\r\ndef')).not.toThrow()
  })

  it('delayed UI acknowledgment never triggers an extra click or Enter', async () => {
    const dispatch = vi.fn()
    let polls = 0
    const slow = vi.fn(() => polls)
    await submitOnce({ verify: () => {}, dispatch, acknowledged: () => ++polls === 153, onSlowReceipt: slow, sleep })
    expect(slow).toHaveBeenCalledTimes(1)
    expect(slow).toHaveReturnedWith(41)
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('handles a cold page that takes over a minute to acknowledge, with one click and one status update', async () => {
    const dispatch = vi.fn(), onSlowReceipt = vi.fn()
    let elapsed = 0
    await submitOnce({
      verify: () => {}, dispatch, onSlowReceipt,
      sleep: async ms => { elapsed += ms },
      acknowledged: () => elapsed >= 65_000
    })
    expect(elapsed).toBeLessThan(70_000)
    expect(dispatch).toHaveBeenCalledOnce()
    expect(onSlowReceipt).toHaveBeenCalledOnce()
  })

  it('does not bring a fast page to the foreground', async () => {
    const onSlowReceipt = vi.fn()
    await submitOnce({ verify: () => {}, dispatch: () => {}, acknowledged: () => true, onSlowReceipt, sleep })
    expect(onSlowReceipt).not.toHaveBeenCalled()
  })

  it('fails closed if no ACK is received or a read fails after the click', async () => {
    for (const acknowledged of [() => false, () => { throw new Error('renderer detached') }]) {
      const dispatch = vi.fn()
      await expect(submitOnce({ verify: () => {}, dispatch, acknowledged, sleep }))
        .rejects.toThrow('SUBMISSION_UNCERTAIN')
      expect(dispatch).toHaveBeenCalledTimes(1)
    }
    expect(guardSubmissionFailure('Timed out waiting for preload command')).toEqual({
      recoverable: false, delivered: undefined
    })
  })
})

interface TestSlot {
  geminiChatId?: string
  accountId: string
  frameParser: { resetTurnState: () => void; feed: () => object[] }
  activeTurnListener?: (ev: WebTapStreamEventPayload) => void
}

async function runDriver(simulate: (s: TestSlot) => PreloadCommandResponse, fresh = false) {
  const bridge = createGeminiBridgeSuite({ mockMode: true })
  const transport = bridge.transport as unknown as {
    sendPreloadCommand: () => Promise<PreloadCommandResponse>
    driveLiveTurnStream: (slot: TestSlot, text: string, lease: object, signal: undefined,
      state: { submitted: boolean }) => AsyncIterable<RawStreamChunk>
  }
  const slot: TestSlot = {
    accountId: 'test', geminiChatId: fresh ? undefined : 'oldchat',
    frameParser: { resetTurnState: () => {}, feed: () => [{ cid: 'c_newchat', generatedImageRefs: [] }] }
  }
  const send = vi.fn(async () => simulate(slot))
  transport.sendPreloadCommand = send
  const events: RawStreamChunk[] = []
  try {
    for await (const event of transport.driveLiveTurnStream(slot, 'hi', {}, undefined, { submitted: false })) {
      events.push(event)
    }
    expect(send).toHaveBeenCalledTimes(1)
    return { events, slot }
  } finally {
    bridge.dispose()
  }
}

describe('bridge live turn, intercepted page IPC', () => {
  it.each(['confirmed', 'missing', 'wrong-token', 'route-change', 'unleased', 'ordinary', 'upload', 'no-receipt'] as const)(
    'watchdog: requires the matching stop proof for a silent goal (%s)', async kind => {
      vi.useFakeTimers()
      const bridge = createGeminiBridgeSuite({ mockMode:true, turnIdleTimeoutMs:1000 })
      const transport = bridge.transport as unknown as {
        sendPreloadCommand: (s: TestSlot, r: { action:string; turnToken?:string; idleGoalToken?:string }) => Promise<PreloadCommandResponse>
        driveLiveTurnStream: (slot: TestSlot, text: string, lease: object, signal: undefined,
          state: { submitted: boolean }, uploads?: number) => AsyncIterable<RawStreamChunk>
      }
      const slot = {
        accountId:'one', geminiChatId:'original', ownerAgentId:'primary', waitForGoalPicker: kind !== 'ordinary',
        leaseOwner:kind === 'unleased' ? undefined : 'one::primary',
        frameParser:{ resetTurnState: () => {}, feed: () => [] }
      }
      const actions:string[] = []
      let token:string | undefined
      let stopToken:string | undefined
      transport.sendPreloadCommand = async (_slot, req) => {
        actions.push(req.action)
        if (req.action === 'submit_prompt') {
          token = req.turnToken
          if (kind === 'no-receipt') await new Promise(r => setTimeout(r,1200))
          return { requestId:'q', ok:true, submitted:{ baselineCount:1, geminiChatId:'original' } }
        }
        stopToken = req.idleGoalToken
        if (kind === 'route-change') slot.geminiChatId = 'other'
        return { requestId:'s', ok:true, ...(kind === 'missing' ? {} :
          { stoppedIdleGoal: kind === 'wrong-token' ? 'different' : token }) }
      }
      const events: RawStreamChunk[] = []
      const run = (async () => {
        for await (const item of transport.driveLiveTurnStream(slot, 'result', {}, undefined, {submitted:false},
          kind === 'upload' ? 1 : 0)) events.push(item)
      })()
      try {
        await vi.advanceTimersByTimeAsync(1500)
        await run
        expect(actions).toEqual(['submit_prompt','stop_generation'])
        expect(token).toBeTruthy()
        expect(stopToken).toBe(['unleased','ordinary','upload','no-receipt'].includes(kind) ? undefined : token)
        expect(events).toHaveLength(1)
        const error = events.at(-1)
        expect(error?.type).toBe('error')
        if (error?.type === 'error') {
          expect(error.delivered).toBe(kind === 'confirmed' ? true : undefined)
          expect(error.confirmedStall).toBe(kind === 'confirmed' ? true : undefined)
        }
      } finally {
        bridge.dispose()
        vi.useRealTimers()
      }
    })

  it.each(['idle wire', 'ignored activity', 'idle DOM', 'new text', 'new thought', 'new DOM'] as const)(
    'bounds idle generation by actual model progress (%s)', async scenario => {
      vi.useFakeTimers()
      const bridge = createGeminiBridgeSuite({ mockMode: true, turnIdleTimeoutMs: 1000 })
      const transport = bridge.transport as unknown as {
        sendPreloadCommand: (slot: TestSlot, request: {action:string; turnToken?: string}) => Promise<PreloadCommandResponse>
        driveLiveTurnStream: (slot: TestSlot, text: string, lease: object, signal: undefined,
          state: { submitted: boolean }) => AsyncIterable<RawStreamChunk>
      }
      const actions: string[] = []
      let token = ''
      transport.sendPreloadCommand = async (_s, req) => {
        actions.push(req.action)
        if (req.turnToken) token = req.turnToken
        return { requestId: 'fixture', ok: true }
      }
      let delta: object = {}
      const slot: TestSlot = {
        accountId: 'test', geminiChatId: 'oldchat',
        frameParser: { resetTurnState: () => {}, feed: () => [{ generatedImageRefs: [], ...delta }] }
      }
      const events: RawStreamChunk[] = []
      const flow = (async () => {
        for await (const e of transport.driveLiveTurnStream(slot, 'hi', {}, undefined, { submitted: false })) events.push(e)
      })()
      const wire = (next:object) => {
        delta = next
        slot.activeTurnListener?.({ kind:'net_stream_chunk', streamId:'s', chunk:'frame' })
      }
      const dom = (fullText: string, turnToken=token) =>
        slot.activeTurnListener?.({ kind: 'dom_fallback_delta', turnToken, fullText, fullThinking:'' })
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(token).toBeTruthy()
        if (scenario.endsWith('DOM')) dom('one')
        else if (scenario !== 'ignored activity') wire({ hasCandidate:true, textSnapshot:'one' })
        await vi.advanceTimersByTimeAsync(800)
        if (scenario === 'new text') wire({hasCandidate:true, textSnapshot:'two'})
        else if (scenario === 'new thought') wire({hasCandidate:true, thinkingDelta:'update'})
        else if (scenario === 'new DOM') dom('two')
        else if (scenario === 'idle DOM') dom('one')
        else if (scenario === 'idle wire') wire({hasCandidate:true, textSnapshot:'one'})
        else {
          slot.activeTurnListener?.({ kind:'net_stream_start', streamId:'noise', transportType:'fetch', url:app })
          slot.activeTurnListener?.({ kind:'url_changed', url:app+'/oldchat' })
          dom('obsolete','other-turn')
          wire({})
        }
        await vi.advanceTimersByTimeAsync(205)
        expect(actions.includes('stop_generation')).toBe(!scenario.startsWith('new'))
        await vi.advanceTimersByTimeAsync(1000)
        await flow
        expect(actions).toEqual(['submit_prompt','stop_generation'])
        expect(events.at(-1)).toMatchObject({ type:'error', code:'NETWORK_ERROR', recoverable:true })
        const last = events.at(-1)
        expect(last?.type === 'error' && last.delivered).toBe(scenario === 'ignored activity' ? undefined : true)
      } finally {
        await vi.advanceTimersByTimeAsync(1500)
        await flow
        bridge.dispose()
        vi.useRealTimers()
      }
    })

  it('keeps the chat binding for a confirmed page failure, without resending', async () => {
    const { events } = await runDriver(s => {
      s.activeTurnListener?.({ kind: 'url_changed', url: app + '/newchat' })
      return { requestId: 'q', ok: false, error: 'GEMINI_PAGE_ERROR', submitted: { baselineCount: 0 } }
    }, true)
    expect(events).toMatchObject([
      { type: 'session_bound', geminiChatId: 'newchat' },
      { type: 'error', delivered: true, recoverable: false, message: expect.stringContaining('GEMINI_PAGE_ERROR') }
    ])
  })

  it.each([true, false])('forwards only the confirmed page retry hint (%s), never a resend', async retrySuggested => {
    const { events } = await runDriver(() => ({
      requestId: 'q', ok: false, error: 'GEMINI_PAGE_ERROR', submitted: { baselineCount: 0, retrySuggested }
    }))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', delivered: true, recoverable: false })
    expect(events[0]?.type === 'error' && !!events[0].retrySuggested).toBe(retrySuggested)
  })

  it('permits a blank SPA route only until a new wire CID is seen on the page', async () => {
    const { events, slot } = await runDriver(s => {
      s.activeTurnListener?.({ kind: 'net_stream_chunk', streamId: 's', chunk: 'frame' })
      s.activeTurnListener?.({ kind: 'url_changed', url: app + '?next=/app/otherchat' })
      s.activeTurnListener?.({ kind: 'url_changed', url: app + '/newchat' })
      s.activeTurnListener?.({ kind: 'url_changed', url: app + '#home' })
      return { requestId: 'q', ok: true }
    }, true)
    expect(events).toMatchObject([
      { type: 'session_bound', geminiChatId: 'newchat' },
      { type: 'error', message: expect.stringContaining('CHAT_CHANGED') }
    ])
    expect(slot.geminiChatId).toBe('newchat')
  })

  it('rejects a conflicting first wire CID even when the new URL was observed earlier', async () => {
    const { events, slot } = await runDriver(s => {
      s.activeTurnListener?.({ kind: 'url_changed', url: app + '/unrelated' })
      s.activeTurnListener?.({ kind: 'net_stream_chunk', streamId: 's', chunk: 'frame' })
      return { requestId: 'q', ok: true }
    }, true)
    expect(events).toMatchObject([{ type: 'error', message: expect.stringContaining('CHAT_CHANGED') }])
    expect(slot.geminiChatId).toBeUndefined()
  })

  it('refuses a partially missing attachment set before any UI command', async () => {
    const bridge = createGeminiBridgeSuite({ mockMode: true })
    const transport = bridge.transport as unknown as {
      sendPreloadCommand: () => void
      injectAttachmentsViaCdp: (slot: object, inputs: Array<{ filePath: string }>) => Promise<void>
    }
    const send = vi.fn()
    transport.sendPreloadCommand = send
    try {
      await expect(transport.injectAttachmentsViaCdp({ view: {} }, [
        { filePath: 'package.json' }, { filePath: 'tests/no-such-attachment-413558.txt' }
      ])).rejects.toThrow('ATTACHMENT_MISSING')
      expect(send).not.toHaveBeenCalled()
      expect(guardSubmissionFailure('ATTACHMENT_MISSING')).toEqual({ delivered: false, recoverable: false })
    } finally { bridge.dispose() }
  })

  it.each([['DRAFT_PRESENT', false], ['SUBMISSION_UNCERTAIN', undefined]] as const)(
    '%s: distinguishes a known refusal from possible delivery', async (reason, delivered) => {
      const { events } = await runDriver(() => ({ requestId: 'q', ok: false, error: reason }))
      expect(events).toMatchObject([{ type: 'error', code: 'DOM_CHANGED', recoverable: false, delivered }])
    }
  )

  it('does not silently rebind a leased slot when Live Web navigates away', async () => {
    const { events, slot } = await runDriver(s => {
      s.activeTurnListener?.({ kind: 'url_changed', url: app + '/another', geminiChatId: 'another' })
      return { requestId: 'q', ok: true, submitted: { baselineCount: 0, geminiChatId: 'another' } }
    })
    expect(events).toMatchObject([{ type: 'error', recoverable: false, delivered: undefined }])
    expect(slot.geminiChatId).toBe('oldchat')
  })
})
