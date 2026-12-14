/// <reference types="vite/client" />

import type { DesktopAgentRendererApi } from '@shared/index'

export interface AgentRendererFileUtils {
  getPathForFile(file: File): string
  getImagePreviewDataUrl(filePath: string): string | null
  /** The whole image (scaled down to maxWidth when wider), for drawing marks on it */
  getImageDataUrl?(filePath: string, maxWidth?: number): string | null
}

declare global {
  interface Window {
    agentApi: DesktopAgentRendererApi
    agentFileUtils?: AgentRendererFileUtils
  }
}

export {}
