'use strict'
// Explicit, opt-in ZIP checks. Does not install, unpack, execute or update a profile.
// Run only from a checkout or application you already trust.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const pinnedKey = 'MCowBQYDK2VwAyEAh0iOU3LeNkKAuoKnxHTGzy3PuXffP6fnHdvHbzzxD/0='
const repository = 'xianshishiyitouzhu-blip/gemini-desktop-agent'
const api = 'https://api.github.com/repos/' + repository + '/releases?per_page=30'
const maxZip = 512 * 1024 * 1024
const maxManifest = 4096

function requireThat(ok, message) { if (!ok) throw Error(message) }
function parts(version) {
  requireThat(typeof version === 'string' && version.length < 48, 'Invalid version.')
  const m = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})(?:-beta\.([1-9]\d{0,6}))?$/.exec(version)
  requireThat(m && m[0] === version, 'Invalid version.')
  return [+m[1], +m[2], +m[3], m[4] ? +m[4] : Infinity]
}
function compare(a, b) {
  const left = parts(a), right = parts(b)
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  }
  return 0
}
function assetName(version) {
  parts(version)
  return 'Gemini-Desktop-Agent-' + version + '-win-x64.zip'
}
function metadata(version, size, sha256) {
  requireThat(Number.isSafeInteger(size) && size > 0 && size <= maxZip, 'Unexpected archive size.')
  requireThat(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), 'Invalid SHA-256.')
  return { schema: 1, repository, version, file: assetName(version), size, sha256 }
}
const payload = info => Buffer.from('Gemini Desktop Agent release v1\n' + JSON.stringify(
  metadata(info.version, info.size, info.sha256)) + '\n')

function verifyManifest(raw, expectedVersion, key = pinnedKey) {
  requireThat(typeof raw === 'string' && Buffer.byteLength(raw) <= maxManifest, 'Unexpected manifest size.')
  let doc
  try { doc = JSON.parse(raw) } catch { throw Error('Invalid manifest JSON.') }
  requireThat(doc && doc.version === expectedVersion, 'Version does not match release.')
  const info = metadata(doc.version, doc.size, doc.sha256)
  const { signature } = doc
  requireThat(typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
    Buffer.from(signature, 'base64').toString('base64') === signature, 'Invalid manifest signature.')
  // Do not accept ambiguous duplicate keys, alternate fields or a different repository/filename.
  requireThat(raw.replace(/\r\n/g, '\n') === JSON.stringify({ ...info, signature }, null, 2) + '\n',
    'Unexpected manifest contents.')
  const pub = crypto.createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' })
  requireThat(pub.asymmetricKeyType === 'ed25519' &&
    crypto.verify(null, payload(info), pub, Buffer.from(signature, 'base64')), 'Publisher signature failed.')
  return info
}

async function hashZip(file) {
  const stat = fs.lstatSync(file)
  requireThat(stat.isFile() && stat.size > 0 && stat.size <= maxZip, 'Invalid ZIP file or size.')
  const hash = crypto.createHash('sha256')
  let size = 0
  for await (const part of fs.createReadStream(file)) {
    size += part.length
    requireThat(size <= stat.size, 'ZIP changed during verification.')
    hash.update(part)
  }
  requireThat(size === stat.size, 'ZIP changed during verification.')
  return { size, sha256: hash.digest('hex') }
}
async function verifyZip(file, raw, version, key = pinnedKey) {
  const info = verifyManifest(raw, version, key)
  requireThat(path.basename(file) === info.file, 'ZIP name does not match release.')
  const actual = await hashZip(file)
  requireThat(actual.sha256 === info.sha256 && actual.size === info.size, 'ZIP digest mismatch.')
  return info
}

function chooseRelease(releases, installed) {
  parts(installed)
  requireThat(Array.isArray(releases) && releases.length <= 30, 'Invalid releases response.')
  let best
  for (const item of releases) {
    if (!item || item.draft !== false || typeof item.tag_name !== 'string' || !item.tag_name.startsWith('v')) continue
    const version = item.tag_name.slice(1)
    try { parts(version) } catch { continue }
    const beta = version.includes('-beta.')
    if (beta !== item.prerelease || (beta && !installed.includes('-beta.'))) continue
    if (compare(version, installed) > 0 && (!best || compare(version, best.version) > 0)) {
      best = { version, assets: item.assets }
    }
  }
  if (!best) return null
  const { version, assets } = best
  const asset = name => {
    const matches = Array.isArray(assets) ? assets.filter(a => a?.name === name && a.state === 'uploaded') : []
    const url = 'https://github.com/' + repository + '/releases/download/v' + version + '/' + name
    requireThat(matches.length === 1 && matches[0].browser_download_url === url, 'Missing or invalid GitHub release asset.')
    return { url, size: matches[0].size, digest: matches[0].digest }
  }
  const name = assetName(version)
  return { version, zip: asset(name), manifest: asset(name + '.json') }
}

const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
async function request(url, max, consume, get = fetch) {
  const signal = AbortSignal.timeout(max > 2 * 1024 * 1024 ? 15 * 60000 : 45000)
  for (let redirects = 0; redirects <= 3; redirects++) {
    const res = await get(url, {
      signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
      headers: { 'User-Agent': 'Gemini-Desktop-Agent-Updates', Accept: url === api ? 'application/vnd.github+json' : '*/*' }
    })
    if ([301, 302, 303, 307, 308].includes(res.status) && url !== api) {
      await res.body?.cancel()
      const location = res.headers.get('location')
      requireThat(location, 'Missing redirect location.')
      let dest
      try { dest = new URL(location) } catch { throw Error('Invalid release redirect.') }
      requireThat(dest.protocol === 'https:' && !dest.username && !dest.password && !dest.port &&
        assetHosts.has(dest.hostname), 'Untrusted release redirect.')
      url = dest.href
      continue
    }
    if (res.status !== 200 || !res.body || Number(res.headers.get('content-length')) > max) {
      await res.body?.cancel()
      throw Error('Release request failed or exceeded size limit (HTTP ' + res.status + ').')
    }
    let size = 0
    for await (const part of res.body) {
      size += part.byteLength
      requireThat(size <= max, 'Download exceeded size limit.')
      consume(part)
    }
    return size
  }
  throw Error('Too many redirects.')
}
async function readText(url, limit, get) {
  const chunks = []
  await request(url, limit, c => chunks.push(Buffer.from(c)), get)
  return Buffer.concat(chunks).toString('utf8')
}

async function checkUpdate(installed, downloadTo, get = fetch, key = pinnedKey) {
  const page = await readText(api, 2 * 1024 * 1024, get)
  let listing
  try { listing = JSON.parse(page) } catch { throw Error('Invalid GitHub release list.') }
  const candidate = chooseRelease(listing, installed)
  if (!candidate) return null
  const { version, manifest, zip } = candidate
  const raw = await readText(manifest.url, maxManifest, get)
  const info = verifyManifest(raw, version, key)
  requireThat(zip.size === info.size && (zip.digest == null || zip.digest === 'sha256:' + info.sha256) &&
    manifest.size === Buffer.byteLength(raw), 'GitHub asset metadata does not match signed manifest.')
  if (!downloadTo) return { info }
  fs.mkdirSync(downloadTo, { recursive: true })
  requireThat(fs.lstatSync(downloadTo).isDirectory(), 'Invalid updates directory.')
  const dir = fs.mkdtempSync(path.join(downloadTo, 'v' + version + '-'))
  const zipPath = path.join(dir, info.file)
  const partial = zipPath + '.part'
  const fd = fs.openSync(partial, 'wx')
  try {
    try {
      const size = await request(zip.url, info.size, part => {
        let offset = 0
        while (offset < part.byteLength) {
          const count = fs.writeSync(fd, part, offset, part.byteLength - offset)
          requireThat(count > 0, 'Short write during download.')
          offset += count
        }
      }, get)
      requireThat(size === info.size, 'Incomplete download.')
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    const actual = await hashZip(partial)
    requireThat(actual.sha256 === info.sha256 && actual.size === info.size, 'ZIP digest mismatch.')
    fs.writeFileSync(zipPath + '.json', raw, { flag: 'wx', flush: true })
    // Publish within our own fresh directory; never replace the running application.
    requireThat(!fs.existsSync(zipPath), 'Destination already exists.')
    fs.renameSync(partial, zipPath)
    return { info, zipPath }
  } finally {
    try { fs.unlinkSync(partial) } catch { /* renamed, or an interrupted download */ }
  }
}

async function main() {
  const cmd = process.argv[2]
  const root = path.resolve(__dirname, '..')
  const portable = !!process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1'
  if (portable) require('./portable-integrity.cjs').verify(root)
  if (cmd === '--verify' && process.argv.length === 4) {
    const zip = path.resolve(process.argv[3])
    const manifest = zip + '.json'
    const stat = fs.lstatSync(manifest)
    requireThat(stat.isFile() && stat.size <= maxManifest, 'Invalid manifest file.')
    const raw = fs.readFileSync(manifest, 'utf8')
    const info = await verifyZip(zip, raw, /^Gemini-Desktop-Agent-(.+)-win-x64\.zip$/.exec(path.basename(zip))?.[1])
    console.log('PASS publisher signature and ZIP:', info.file, info.sha256)
    return
  }
  requireThat(process.argv.length === 3 && ['--check-update', '--download-update'].includes(cmd),
    'Use --check-update, --download-update or --verify path-to-zip.')
  const current = require('../package.json').version
  console.log('Checking GitHub Releases. Current:', current)
  const dir = portable ? path.join(root, '../Updates') : path.join(root, 'release/Updates')
  const update = await checkUpdate(current, cmd === '--download-update' ? dir : undefined)
  if (!update) return console.log('No newer compatible release found.')
  console.log('Publisher manifest verified:', update.info.file, update.info.sha256)
  if (!update.zipPath) return console.log('Run with --download-update to save a verified copy.')
  console.log('ZIP verified:', update.zipPath)
  console.log('Not installed. Close the client, back up the profile and extract to a NEW folder. Keep the previous version.')
}
module.exports = { pinnedKey, metadata, assetName, payload, hashZip, verifyZip, verifyManifest, compare, chooseRelease, checkUpdate }
if (require.main === module) main().catch(e => {
  console.error('Update check failed:', e.message)
  process.exitCode = 1
})
