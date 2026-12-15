import type { HomeAccountReading } from '@shared/webAccount'
import type { DiscoveredWebModel, GeminiModelTier, WebModelCheck } from '@shared/contracts/transport'

export const WEB_TAP_IPC = {
  STREAM_EVENT: 'gda-web-tap:stream-event',
  COMMAND_REQ: 'gda-web-tap:cmd-req',
  COMMAND_RES: 'gda-web-tap:cmd-res'
} as const

export type WebTapStreamEventPayload =
  | { kind: 'slow_receipt'; turnToken: string }
  | {
      kind: 'net_stream_start'
      streamId: string
      transportType: 'xhr' | 'fetch'
      url: string
    }
  | {
      kind: 'net_stream_chunk'
      streamId: string
      chunk: string
    }
  | {
      kind: 'net_stream_end'
      streamId: string
      status: number
    }
  | {
      kind: 'net_stream_error'
      streamId: string
      error: string
    }
  | {
      kind: 'url_changed'
      url: string
      geminiChatId?: string
    }
  | {
      kind: 'dom_fallback_delta'
      turnToken: string
      fullText: string
      fullThinking: string
    }
  | {
      kind: 'dom_fallback_complete'
      turnToken: string
      fullText: string
      fullThinking: string
      interrupted?: boolean
    }
  | {
      kind: 'captcha_detected'
      reason: string
      url: string
    }

export type PreloadCommandRequest = { homeReading?: HomeAccountReading } & (
  | { requestId: string; action: 'probe_auth' }
  | { requestId: string; action: 'check_captcha' }
  | { requestId: string; action: 'discover_models' }
  | { requestId: string; action: 'peek_model_picker'; goalHome?: true }
  | { requestId: string; action: 'switch_model'; model: GeminiModelTier }
  | { requestId: string; action: 'prepare_file_input' }
  | {
      requestId: string
      action: 'submit_prompt'
      expectedModel?: GeminiModelTier
      text: string
      turnToken: string
      /** Arm one local, exact-bubble check only in an already bound goal. */
      watchIdleGoal?: true
    }
  | { requestId: string; action: 'stop_generation'; idleGoalToken?: string }
  | { requestId: string; action: 'harvest_images' }
  | { requestId: string; action: 'start_new_chat' }
)

export interface HarvestedWebImage {
  mimeType: string
  base64Data: string
  alt?: string
}

export interface PreloadCommandResponse {
  requestId: string
  ok: boolean
  error?: string
  /** True only when no picker appeared and no model choice was made. */
  modelPickerPending?: true
  /** Client stopped the same still-empty turn in place. Not a general delivery ACK. */
  stoppedIdleGoal?: string
  /** Layout signal only. Does not attest login or the selected model. */
  pickerVisible?: boolean
  /** Visible picker label after selection, never the requested model echoed back. */
  modelCheck?: WebModelCheck
  auth?: {
    authenticated: boolean
    /** Explicit login button/redirect, as opposed to a still loading or unfamiliar UI. */
    signedOut?: boolean
    email?: string
    hasComposer: boolean
    /** Signed-in home still presents a loading shell without a model menu. */
    waitingForControls?: boolean
    /** No second animation frame yet. Layout evidence only, never an authentication signal. */
    framePending?: boolean
    url: string
  }
  captcha?: {
    detected: boolean
    reason?: string
  }
  fileInputSelector?: string
  submitted?: {
    /** Exact retry card adjacent to the matched, newly submitted prompt. */
    retrySuggested?: boolean
    baselineCount: number
    geminiChatId?: string
  }
  discoveredModels?: DiscoveredWebModel[]
  images?: HarvestedWebImage[]
}
