import type {
  ChecklistStep,
  QuestionItem,
  RegisteredTool,
  StepStatus,
  ToolResultPayload
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'

const VALID_STEP_STATUSES = new Set<StepStatus>([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed'
])

export function createFlowControlTools(deps: {
  store: SqliteStore
  onFocusUpdated?: (conversationId: string, focusText: string) => void
  onStepsUpdated?: (conversationId: string, steps: ChecklistStep[]) => void
}): RegisteredTool[] {
  const updateFocusTool: RegisteredTool = {
    name: 'update_focus',
    source: 'builtin',
    tier: 'core',
    description:
      'Update the live high-level status banner shown to the user while tool calls execute (3-8 words present-participle phrase).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        focus: {
          type: 'string',
          description: 'Concise phrase describing the current phase, e.g. "Inspecting auth flow".'
        }
      },
      required: ['focus']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const focus = String(args.focus ?? '').trim()
      if (!focus) {
        return { ok: false, outputText: 'Error: focus cannot be empty.' }
      }
      deps.store.updateConversation(ctx.conversationId, { focusText: focus })
      deps.onFocusUpdated?.(ctx.conversationId, focus)
      return {
        ok: true,
        outputText: 'OK',
        uiMeta: { focusText: focus }
      }
    }
  }

  const updateStepsTool: RegisteredTool = {
    name: 'update_steps',
    source: 'builtin',
    tier: 'core',
    description:
      'Update the live ordered checklist of steps (3 to 12 items) shown in the workbench header. Always pass the full list.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short imperative step title (2-6 words).' },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done', 'skipped', 'failed']
              }
            },
            required: ['title', 'status']
          }
        }
      },
      required: ['steps']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      if (!Array.isArray(args.steps)) {
        return { ok: false, outputText: 'Error: steps must be an array.' }
      }
      const steps: ChecklistStep[] = args.steps.slice(0, 12).map((raw) => {
        const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
        const rawStatus = String(rec.status ?? 'pending') as StepStatus
        return {
          title: String(rec.title ?? 'Step'),
          status: VALID_STEP_STATUSES.has(rawStatus) ? rawStatus : 'pending'
        }
      })

      deps.store.updateConversation(ctx.conversationId, { steps })
      deps.onStepsUpdated?.(ctx.conversationId, steps)
      return {
        ok: true,
        outputText: 'OK',
        uiMeta: { checklistSteps: steps }
      }
    }
  }

  const askQuestionTool: RegisteredTool = {
    name: 'ask_question',
    source: 'builtin',
    tier: 'core',
    description:
      'Present one or more structured multiple-choice questions to the user in the UI and wait for their selected answers.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'The question text.' },
              options: {
                type: 'array',
                items: { type: 'string' },
                description: 'Choices (put recommended first prefixed with "(Recommended)").'
              },
              is_multi_select: { type: 'boolean' }
            },
            required: ['question', 'options']
          }
        }
      },
      required: ['questions']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      if (!Array.isArray(args.questions) || args.questions.length === 0) {
        return { ok: false, outputText: 'Error: questions must be a non-empty array.' }
      }
      const normalized: QuestionItem[] = args.questions.map((q) => {
        const rec = (q && typeof q === 'object' ? q : {}) as Record<string, unknown>
        return {
          question: String(rec.question ?? ''),
          options: Array.isArray(rec.options) ? rec.options.map((o) => String(o)) : [],
          is_multi_select: Boolean(rec.is_multi_select)
        }
      })

      try {
        const answers = await ctx.requestUserQuestions(normalized, ctx.callId)
        const lines = Object.entries(answers).map(([q, ans]) => `- Q: ${q}\n  A: ${ans}`)
        return {
          ok: true,
          outputText: `User answered:\n${lines.join('\n')}`
        }
      } catch (err) {
        return {
          ok: false,
          outputText: `Question prompt cancelled or interrupted: ${(err as Error).message}`
        }
      }
    }
  }

  return [updateFocusTool, updateStepsTool, askQuestionTool]
}
