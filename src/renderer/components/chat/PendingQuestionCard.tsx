import React, { useEffect, useState } from 'react'
import { Check, MessageCircleQuestion } from 'lucide-react'
import type { PendingQuestionRequest } from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { cx } from '@renderer/lib/format'
import { Button, Chip, Kbd } from '@renderer/components/common/ui'

interface QuestionSelectionState {
  selectedOptions: string[]
  otherChecked: boolean
  otherText: string
}

const EMPTY_STATE: QuestionSelectionState = { selectedOptions: [], otherChecked: false, otherText: '' }

function parseOptionMeta(rawOption: string): { recommended: boolean; cleanText: string } {
  const recommendedRe = /^\(Recommended\)\s*/i
  if (recommendedRe.test(rawOption)) {
    return { recommended: true, cleanText: rawOption.replace(recommendedRe, '').trim() }
  }
  return { recommended: false, cleanText: rawOption }
}

const SelectGlyph: React.FC<{ multi: boolean; checked: boolean; index?: number }> = ({
  multi,
  checked,
  index
}) => {
  if (multi) {
    return (
      <span
        className={cx(
          'w-4 h-4 rounded-[5px] border flex items-center justify-center shrink-0 transition-colors',
          checked ? 'bg-accent border-accent text-on-accent' : 'border-line-strong'
        )}
      >
        {checked && <Check className="w-3 h-3" strokeWidth={3} />}
      </span>
    )
  }
  if (index !== undefined && !checked) {
    return (
      <span className="w-4 h-4 rounded-[5px] border border-line-strong text-[10px] font-mono text-fg-3 flex items-center justify-center shrink-0">
        {index}
      </span>
    )
  }
  return (
    <span
      className={cx(
        'w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors',
        checked ? 'border-accent' : 'border-line-strong'
      )}
    >
      {checked && <span className="w-2 h-2 rounded-full bg-accent" />}
    </span>
  )
}

export const PendingQuestionCard: React.FC<{ request: PendingQuestionRequest }> = ({ request }) => {
  const submitQuestionAnswer = useAgentStore((s) => s.submitQuestionAnswer)
  const [submitting, setSubmitting] = useState(false)
  const [stateByIdx, setStateByIdx] = useState<Record<number, QuestionSelectionState>>({})

  // Pre-select the (Recommended) option when a new question arrives
  useEffect(() => {
    const initial: Record<number, QuestionSelectionState> = {}
    request.questions.forEach((q, idx) => {
      const recOpt = q.options.find((opt) => /^\(Recommended\)/i.test(opt))
      initial[idx] = { selectedOptions: recOpt ? [recOpt] : [], otherChecked: false, otherText: '' }
    })
    setStateByIdx(initial)
  }, [request.requestId, request.questions])

  const toggleOption = (qIdx: number, rawOption: string, isMulti: boolean) => {
    setStateByIdx((prev) => {
      const cur = prev[qIdx] ?? EMPTY_STATE
      if (isMulti) {
        const exists = cur.selectedOptions.includes(rawOption)
        return {
          ...prev,
          [qIdx]: {
            ...cur,
            selectedOptions: exists
              ? cur.selectedOptions.filter((o) => o !== rawOption)
              : [...cur.selectedOptions, rawOption]
          }
        }
      }
      return { ...prev, [qIdx]: { ...cur, selectedOptions: [rawOption], otherChecked: false } }
    })
  }

  const toggleOther = (qIdx: number, isMulti: boolean) => {
    setStateByIdx((prev) => {
      const cur = prev[qIdx] ?? EMPTY_STATE
      if (isMulti) return { ...prev, [qIdx]: { ...cur, otherChecked: !cur.otherChecked } }
      return { ...prev, [qIdx]: { ...cur, selectedOptions: [], otherChecked: true } }
    })
  }

  const setOtherText = (qIdx: number, text: string, isMulti: boolean) => {
    setStateByIdx((prev) => {
      const cur = prev[qIdx] ?? EMPTY_STATE
      return {
        ...prev,
        [qIdx]: {
          selectedOptions: isMulti ? cur.selectedOptions : [],
          otherChecked: text.trim().length > 0 ? true : cur.otherChecked,
          otherText: text
        }
      }
    })
  }

  const canSubmit = request.questions.every((_q, idx) => {
    const st = stateByIdx[idx]
    if (!st) return false
    return st.selectedOptions.length > 0 || (st.otherChecked && st.otherText.trim().length > 0)
  })

  const answeredCount = request.questions.filter((_q, idx) => {
    const st = stateByIdx[idx]
    return Boolean(st && (st.selectedOptions.length > 0 || (st.otherChecked && st.otherText.trim())))
  }).length

  const doSubmit = async () => {
    if (!canSubmit || submitting) return
    setSubmitting(true)
    try {
      const payload: Record<string, string> = {}
      request.questions.forEach((q, idx) => {
        const st = stateByIdx[idx]
        const chosen: string[] = [...(st?.selectedOptions ?? [])]
        if (st?.otherChecked && st.otherText.trim()) chosen.push(`Other: ${st.otherText.trim()}`)
        const key = payload[q.question] !== undefined ? `${q.question} (#${idx + 1})` : q.question
        payload[key] = chosen.join(', ')
      })
      await submitQuestionAnswer(request.requestId, payload)
    } finally {
      setSubmitting(false)
    }
  }

  // Single question + single select: number keys pick an option (Claude Code style)
  const singleQuick = request.questions.length === 1 && !request.questions[0]?.is_multi_select
  useEffect(() => {
    if (!singleQuick) return
    const q = request.questions[0]
    if (!q) return
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const n = Number(e.key)
      if (Number.isInteger(n) && n >= 1 && n <= q.options.length) {
        e.preventDefault()
        toggleOption(0, q.options[n - 1]!, false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [singleQuick, request.questions])

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void doSubmit()
      }}
      className="rounded-2xl border border-accent/35 bg-raised gda-shadow overflow-hidden gda-pop-in"
    >
      <div className="flex items-center gap-2 px-4 h-10 border-b border-line">
        <MessageCircleQuestion className="w-4 h-4 text-accent" />
        <span className="text-[13px] font-medium text-fg">Agent 需要你的决定</span>
        <span className="flex-1" />
        <span className="text-[11.5px] text-fg-4 tabular-nums">
          已回答 {answeredCount}/{request.questions.length}
        </span>
      </div>

      <div className="px-4 py-3 space-y-4 max-h-[42vh] overflow-y-auto">
        {request.questions.map((q, qIdx) => {
          const isMulti = Boolean(q.is_multi_select)
          const st = stateByIdx[qIdx] ?? EMPTY_STATE

          return (
            <div key={qIdx} className="space-y-2">
              <div className="flex items-start gap-2">
                {request.questions.length > 1 && (
                  <span className="mt-[1px] text-[11px] font-mono text-fg-4 shrink-0">Q{qIdx + 1}</span>
                )}
                <span className="text-[13.5px] text-fg leading-snug">{q.question}</span>
                <span className="mt-[2px] text-[11px] text-fg-4 shrink-0">{isMulti ? '可多选' : '单选'}</span>
              </div>

              <div className="flex flex-col gap-1">
                {q.options.map((rawOpt, optIdx) => {
                  const { recommended, cleanText } = parseOptionMeta(rawOpt)
                  const checked = st.selectedOptions.includes(rawOpt)
                  return (
                    <button
                      key={rawOpt}
                      type="button"
                      onClick={() => toggleOption(qIdx, rawOpt, isMulti)}
                      className={cx(
                        'flex items-center gap-2.5 min-h-9 px-3 py-1.5 rounded-xl border text-left text-[13px] transition-colors',
                        checked
                          ? 'border-accent/50 bg-accent/[0.07] text-fg'
                          : 'border-line bg-main text-fg-2 hover:border-line-strong hover:text-fg'
                      )}
                    >
                      <SelectGlyph
                        multi={isMulti}
                        checked={checked}
                        index={singleQuick && optIdx < 9 ? optIdx + 1 : undefined}
                      />
                      <span className="flex-1 min-w-0 break-words">{cleanText}</span>
                      {recommended && <Chip tone="accent">推荐</Chip>}
                    </button>
                  )
                })}

                <div
                  className={cx(
                    'flex items-center gap-2.5 min-h-9 px-3 rounded-xl border text-[13px] transition-colors',
                    st.otherChecked ? 'border-accent/50 bg-accent/[0.07]' : 'border-line bg-main'
                  )}
                >
                  <button
                    type="button"
                    onClick={() => toggleOther(qIdx, isMulti)}
                    className="flex items-center gap-2.5 text-fg-2 shrink-0"
                  >
                    <SelectGlyph multi={isMulti} checked={st.otherChecked} />
                    <span>其他</span>
                  </button>
                  <input
                    type="text"
                    value={st.otherText}
                    onChange={(e) => setOtherText(qIdx, e.target.value, isMulti)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        void doSubmit()
                      }
                    }}
                    placeholder="输入自定义回答…"
                    className="flex-1 min-w-0 h-8 bg-transparent text-fg placeholder:text-fg-4 focus:outline-none"
                  />
                </div>
              </div>
            </div>
          )
        })}
      </div>

      <div className="flex items-center gap-2 px-4 h-11 border-t border-line">
        <span className="text-[11.5px] text-fg-4 flex items-center gap-1.5">
          {singleQuick ? (
            <>
              <Kbd>1-9</Kbd> 选择
            </>
          ) : (
            '每个问题都需要回答后才能提交'
          )}
        </span>
        <span className="flex-1" />
        <Button type="submit" variant="primary" size="sm" disabled={!canSubmit || submitting}>
          {submitting ? '提交中…' : '提交回答'}
        </Button>
      </div>
    </form>
  )
}
