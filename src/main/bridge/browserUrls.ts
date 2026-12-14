import { pathToFileURL } from 'node:url'

const LOCAL_HOST_PREFIX_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?::\d{1,5})?(?=[/?#]|$)/i

/** 0.0.0.0 and [::] are addresses servers listen on; a browser on Windows cannot open them. */
function toOpenableHost(url: string): string {
  return url.replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])(?=[:/?#]|$)/i, '$1localhost')
}

/**
 * What the controlled browser loads for a URL or path the agent gave: local dev servers over
 * http (localhost:5173 is not https), file paths as file:// URLs, anything else as https.
 */
export function normalizeBrowserUrl(raw: string): string {
  const input = raw.trim()
  if (!input || /^about:blank$/i.test(input)) return 'about:blank'
  if (/^file:\/\//i.test(input)) return input
  if (/^https?:\/\//i.test(input)) return toOpenableHost(input)
  const isWindowsPath = /^[a-zA-Z]:[\\/]/.test(input) || /^\\\\[^\\]/.test(input)
  if (isWindowsPath || (process.platform !== 'win32' && input.startsWith('/'))) {
    return pathToFileURL(input).href
  }
  if (LOCAL_HOST_PREFIX_RE.test(input)) return toOpenableHost(`http://${input}`)
  return `https://${input}`
}

/** A page on this machine: a local dev server or a file. */
export function isLocalPageUrl(url: string): boolean {
  if (/^file:\/\//i.test(url)) return true
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      /^127(?:\.\d{1,3}){3}$/.test(host) ||
      host === '[::1]' ||
      host === '0.0.0.0'
    )
  } catch {
    return false
  }
}

const LOCAL_URL_RE =
  /\bhttps?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|\[::\])(?::\d{2,5})?(?:\/[^\s'"`<>)\]]*)?/gi
/** Lines in which dev servers announce where they serve (Vite, Next, CRA, webpack, Astro, Flask, Django, http.server...) */
const SERVER_ANNOUNCE_RE =
  /\b(?:local|loopback|running (?:at|on)|listening (?:at|on)|serving|server (?:running|started|ready|at)|available (?:at|on)|view your app|you can now view|open your browser|ready on|started (?:server|at)|app (?:running|available))/i

/**
 * The page a dev server serves, from its output: the first local URL on a line where a server
 * says where it listens, else the first local URL at all.
 */
export function findDevServerUrl(output: string): string | null {
  // eslint-disable-next-line no-control-regex
  const clean = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n')
  let fallback: string | null = null
  for (const line of clean.split('\n')) {
    const matches = line.match(LOCAL_URL_RE)
    if (!matches) continue
    const url = toOpenableHost(matches[0]!.replace(/[.,;:*]+$/, ''))
    if (SERVER_ANNOUNCE_RE.test(line)) return url
    fallback ??= url
  }
  return fallback
}
