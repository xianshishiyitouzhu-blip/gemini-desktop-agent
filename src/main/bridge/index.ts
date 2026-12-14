import type { BrowserWindow } from 'electron'
import {
  ControlledBrowserService,
  type ControlledBrowserServiceOptions
} from './ControlledBrowserService'
import {
  ElectronWebviewTransport,
  type ElectronWebviewTransportOptions,
  type MockTurnResponder
} from './ElectronWebviewTransport'
import {
  classifyGeminiErrorCode,
  GeminiFrameStreamParser,
  type ClassifiedGeminiError,
  type ExtractedFrameDelta,
  type RemoteGeneratedImageRef
} from './GeminiFrameStreamParser'
import {
  DEFAULT_ANTI_BAN_POLICY,
  MultiAccountPoolManager,
  type AccountPoolPersistenceAdapter,
  type AccountTurnLease,
  type AcquireAccountLeaseOptions,
  type MultiAccountPoolCallbacks
} from './MultiAccountPoolManager'
import {
  buildChromeClientHints,
  buildCleanChromeUserAgent,
  resolveChromiumMajorVersion,
  StealthSessionFactory,
  type ManagedBrowserLaunchOptions,
  type ManagedBrowserLaunchResult,
  type StealthSessionOptions
} from './StealthSessionFactory'
import {
  WEB_TAP_IPC,
  type HarvestedWebImage,
  type PreloadCommandRequest,
  type PreloadCommandResponse,
  type WebTapStreamEventPayload
} from './webTapProtocol'

export {
  StealthSessionFactory,
  resolveChromiumMajorVersion,
  buildCleanChromeUserAgent,
  buildChromeClientHints,
  MultiAccountPoolManager,
  DEFAULT_ANTI_BAN_POLICY,
  GeminiFrameStreamParser,
  classifyGeminiErrorCode,
  ElectronWebviewTransport,
  ControlledBrowserService,
  WEB_TAP_IPC
}

export type {
  StealthSessionOptions,
  ManagedBrowserLaunchOptions,
  ManagedBrowserLaunchResult,
  AccountPoolPersistenceAdapter,
  MultiAccountPoolCallbacks,
  AcquireAccountLeaseOptions,
  AccountTurnLease,
  RemoteGeneratedImageRef,
  ExtractedFrameDelta,
  ClassifiedGeminiError,
  ElectronWebviewTransportOptions,
  MockTurnResponder,
  ControlledBrowserServiceOptions,
  WebTapStreamEventPayload,
  PreloadCommandRequest,
  PreloadCommandResponse,
  HarvestedWebImage
}

export interface CreateGeminiBridgeSuiteOptions {
  onSlowReceipt?: ElectronWebviewTransportOptions['onSlowReceipt']
  onWebPreflight?: ElectronWebviewTransportOptions['onWebPreflight']
  persistence?: AccountPoolPersistenceAdapter
  callbacks?: MultiAccountPoolCallbacks
  getHostWindow?: () => BrowserWindow | null
  maxWarmViews?: number
  turnIdleTimeoutMs?: number
  mockMode?: boolean
}

export interface GeminiBridgeSuite {
  sessionFactory: StealthSessionFactory
  accountPool: MultiAccountPoolManager
  transport: ElectronWebviewTransport
  browserController: ControlledBrowserService
  dispose: () => void
}

/**
 * Convenience factory wiring StealthSessionFactory, MultiAccountPoolManager,
 * ElectronWebviewTransport, and ControlledBrowserService into one cohesive lifecycle unit.
 */
export function createGeminiBridgeSuite(
  opts: CreateGeminiBridgeSuiteOptions = {}
): GeminiBridgeSuite {
  const sessionFactory = new StealthSessionFactory()
  const accountPool = new MultiAccountPoolManager(opts.persistence, opts.callbacks)
  const transport = new ElectronWebviewTransport({
    onSlowReceipt: opts.onSlowReceipt,
    onWebPreflight: opts.onWebPreflight,
    accountPool,
    sessionFactory,
    getHostWindow: opts.getHostWindow,
    maxWarmViews: opts.maxWarmViews,
    turnIdleTimeoutMs: opts.turnIdleTimeoutMs,
    mockMode: opts.mockMode
  })
  const browserController = new ControlledBrowserService({
    sessionFactory,
    getHostWindow: opts.getHostWindow,
    mockMode: opts.mockMode
  })

  return {
    sessionFactory,
    accountPool,
    transport,
    browserController,
    dispose: () => {
      transport.dispose()
      browserController.dispose()
      accountPool.dispose()
    }
  }
}
