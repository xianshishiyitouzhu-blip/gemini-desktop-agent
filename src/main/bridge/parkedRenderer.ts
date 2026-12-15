import type { WebContentsView } from 'electron'
import { accountHomeForChat } from '@shared/webAccount'
import { matchesComposerTarget } from '@shared/composerGuard'
import type { PreloadCommandResponse } from './webTapProtocol'

const BLANK = 'data:text/html,'

function parked(view: WebContentsView): boolean {
  const { x, width } = view.getBounds()
  return width > 0 && x + width < 0
}

/**
 * Windows / Electron: a view born outside the window can load the editor
 * yet never run its second animation frame. Disabling timer throttling alone
 * does not create a compositor surface. The drawer must stay user-controlled.
 */
export class ParkedRenderer {
  private readonly prepared = new WeakSet<WebContentsView>()
  private readonly cold = new WeakSet<WebContentsView>()

  /** Only called when creating a new slot, before exposing it or loading a
   * remote URL. An inert, local document gives the next renderer a surface.
   * Never reload or move a page to prime it. */
  async prepare(view: WebContentsView): Promise<void> {
    const page = view.webContents
    if (page.isDestroyed() || page.getURL() || !parked(view)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        page.loadURL(BLANK),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('后台网页初始化超时，未发送。')), 3_000)
        })
      ])
      if (page.isDestroyed() || page.getURL() !== BLANK) throw new Error('后台窗口已变化，未发送。')
      this.prepared.add(view)
      this.cold.add(view)
    } finally {
      clearTimeout(timer)
    }
  }

  /** Chromium can discard the surface on a full navigation, even when the
   * WebContents and its bounds stay the same. Never re-arm on SPA URL changes,
   * timers or repeated probes of an existing document. */
  didNavigate(view: WebContentsView, url: string): void {
    if (!this.prepared.has(view)) return
    this.cold.delete(view)
    if (!view.webContents.isDestroyed() && parked(view) &&
        (matchesComposerTarget(url, {}) || accountHomeForChat(url))) this.cold.add(view)
  }

  needsProbe(view: WebContentsView): boolean {
    return this.cold.has(view) && !view.webContents.isDestroyed() && parked(view)
  }

  /** One compositor request per new document, only after an affirmative reading
   * from its own signed-in app page. This never establishes login, chooses a
   * model or acknowledges a send. The normal preflight is still mandatory. */
  async afterProbe(view: WebContentsView, res: PreloadCommandResponse): Promise<void> {
    if (!this.cold.has(view)) return
    const auth = res.auth
    const page = view.webContents
    if (!res.ok || !auth?.authenticated || auth.signedOut !== false ||
        (!matchesComposerTarget(auth.url, {}) && !accountHomeForChat(auth.url)) ||
        page.isDestroyed() || page.getURL() !== auth.url) return
    this.cold.delete(view)
    if (auth.framePending) await this.requestFrame(view)
  }

  /** The dedicated, never-mounted, non-interactive startup probe can have the
   * opposite dependency: its badge mounts only *after* a paint. The transport
   * must first rule out redirects, sign-out, a leased tab and challenges. This
   * operation cannot establish login; a separate, fresh DOM reading must. */
  async afterColdHomeProbe(view: WebContentsView, res: PreloadCommandResponse): Promise<void> {
    const auth = res.auth
    if (!this.cold.has(view) || !res.ok || auth?.authenticated !== false || auth.signedOut !== false ||
        !auth.framePending || auth.url !== 'https://gemini.google.com/app' ||
        view.webContents.isDestroyed() || view.webContents.getURL() !== auth.url || !parked(view)) return
    this.cold.delete(view)
    await this.requestFrame(view)
  }

  private async requestFrame(view: WebContentsView): Promise<void> {
    const page = view.webContents
    if (page.isDestroyed() || !parked(view) || page.isBeingCaptured()) return
    // Electron has no "request frame" API for a parked, non-OSR view.
    // Use the compositor's copy request with NO intersection with the page.
    // A missing rect or zero width would mean the full page; never use either.
    // Depending on the Chromium version an empty rectangle produces a 0x0
    // result or a rejected copy. Neither is proof of readiness; no image is
    // read, encoded, stored or sent.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        page.capturePage({ x: -8192, y: -8192, width: 1, height: 1 }, { stayHidden: true }).then(() => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 650) })
      ])
    } catch {
      // A torn-down, swapped or unsupported surface leaves the normal bounded
      // picker wait in effect. Never unpark a slot or reissue a command here.
    } finally {
      clearTimeout(timer)
    }
  }
}
