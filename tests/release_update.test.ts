import { createHash, generateKeyPairSync, sign, createPublicKey } from 'node:crypto'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'

const update = createRequire(import.meta.url)('../scripts/release-update.cjs')
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const testKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const repository = 'xianshishiyitouzhu-blip/gemini-desktop-agent'
const installed = '1.0.0-beta.1'
const newer = '1.0.0-beta.2'
const bytes = 'archive'
function fixture(version = newer) {
  const digest = createHash('sha256').update(bytes).digest('hex')
  const info = update.metadata(version, bytes.length, digest)
  const signature = sign(null, update.payload(info), privateKey).toString('base64')
  const raw = JSON.stringify({ ...info, signature }, null, 2) + '\n'
  const asset = (name: string, size: number) => ({
    name, state: 'uploaded', size,
    browser_download_url: 'https://github.com/' + repository + '/releases/download/v' + version + '/' + name
  })
  const release = {
    tag_name: 'v' + version, draft: false, prerelease: version.includes('-beta.'),
    assets: [{ ...asset(info.file, bytes.length), digest: 'sha256:' + digest }, asset(info.file + '.json', raw.length)]
  }
  return { info, raw, release }
}
function network(replies: Response[]) {
  const sent: string[] = []
  const get = async (url: string, options: RequestInit) => {
    sent.push(url)
    expect(options.redirect).toBe('manual')
    expect(options.credentials).toBe('omit')
    expect(new Headers(options.headers).has('authorization')).toBe(false)
    const response = replies.shift()
    if (!response) throw Error('Unexpected request')
    return response
  }
  return { get, sent }
}
const feed = (data: unknown) => new Response(JSON.stringify([data]))
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })
const { raw, release, info } = fixture()
describe('signed opt-in Windows releases', () => {
  const parent = realpathSync.native(resolve(tmpdir()))
  let root: string
  beforeEach(() => { root = mkdtempSync(join(parent, 'gda-update-')) })
  afterEach(() => {
    if (dirname(root) === parent && realpathSync.native(root) === root &&
        /^gda-update-[a-zA-Z0-9]{6}$/.test(basename(root))) rmSync(root, { recursive: true })
  })
  it('pins an Ed25519 public key, rejects a different publisher and accepts a valid test signature', () => {
    expect(createPublicKey({ key: Buffer.from(update.pinnedKey, 'base64'), format: 'der', type: 'spki' })
      .asymmetricKeyType).toBe('ed25519')
    expect(() => update.verifyManifest(raw, newer)).toThrow(/signature/)
    expect(update.verifyManifest(raw, newer, testKey)).toEqual(info)
    expect(() => update.verifyManifest(raw, installed, testKey)).toThrow()
  })
  it.each([
    raw.replace('blip', 'evil'), raw.replace('win-x64', 'win-arm64'), raw.replace(info.sha256, '0'.repeat(64)),
    raw.replace('"schema": 1', '"schema": 0, "schema": 1'), raw.replace('"size": 7', '"size": 9'),
    '{}', ' '.repeat(4097)
  ])('does not interpret modified metadata (case %#)', changed => {
    expect(() => update.verifyManifest(changed, newer, testKey)).toThrow()
  })
  it('compares numeric versions and refuses downgrades or a stable to prerelease switch', () => {
    expect(update.compare('1.0.0-beta.11', '1.0.0-beta.2')).toBe(1)
    expect(update.compare('1.0.0', '1.0.0-beta.11')).toBe(1)
    expect(update.chooseRelease([release, fixture('1.1.0-beta.1').release], '1.0.0')).toBeNull()
    expect(update.chooseRelease([release, fixture('1.0.0').release], newer).version).toBe('1.0.0')
    expect(update.chooseRelease([release], newer)).toBeNull()
    expect(update.chooseRelease([{ ...release, draft: true }], installed)).toBeNull()
    expect(() => update.assetName('1.0.0/../../file')).toThrow()
    expect(() => update.assetName('1.0.0-beta.01')).toThrow()
    expect(() => update.assetName('1.0.0\n')).toThrow()
  })
  it('requires the exact repository, tag and unique asset names', () => {
    const [zip, manifest] = release.assets
    for (const assets of [[zip], [zip, manifest, manifest], [{ ...zip, browser_download_url: 'https://example.org' }, manifest]]) {
      expect(() => update.chooseRelease([{ ...release, assets }], installed)).toThrow()
    }
  })
  it('does not fetch an archive when only checking, or any asset when current', async () => {
    const check = network([feed(release), new Response(raw), feed(release)])
    expect(await update.checkUpdate(installed, undefined, check.get, testKey)).toEqual({ info })
    expect(await update.checkUpdate(newer, undefined, check.get, testKey)).toBeNull()
    expect(check.sent.length).toBe(3)
    expect(check.sent[1]).toBe(release.assets[1].browser_download_url)
  })
  it('stages only verified bytes in a new folder and supports an independent offline check', async () => {
    const original = join(root, info.file)
    writeFileSync(original, 'preserve this')
    const test = network([feed(release), new Response(raw),
      redirect('https://release-assets.githubusercontent.com/payload'), new Response(bytes)])
    const result = await update.checkUpdate(installed, root, test.get, testKey)
    expect(readFileSync(original, 'utf8')).toBe('preserve this')
    expect(readFileSync(result.zipPath, 'utf8')).toBe(bytes)
    expect(await update.verifyZip(result.zipPath, readFileSync(result.zipPath + '.json', 'utf8'), newer, testKey)).toEqual(info)
    writeFileSync(result.zipPath, 'changed')
    await expect(update.verifyZip(result.zipPath, raw, newer, testKey)).rejects.toThrow(/digest/)
  })
  it.each(['https://github.com.example.org/a', 'https://release-assets.githubusercontent.com:99/a',
    'http://objects.githubusercontent.com/f', 'https://user@objects.githubusercontent.com/a',
    'https://127.0.0.1/'])('rejects a non-release redirect: %s', async location => {
    const test = network([feed(release), redirect(location)])
    await expect(update.checkUpdate(installed, root, test.get, testKey)).rejects.toThrow(/redirect/)
    expect(test.sent.length).toBe(2)
    expect(readdirSync(root)).toEqual([])
  })
  it.each(['a', 'changed', 'too long'])('never publishes a short, corrupt or oversized ZIP: %s', async data => {
    const test = network([feed(release), new Response(raw), new Response(data)])
    await expect(update.checkUpdate(installed, root, test.get, testKey)).rejects.toThrow()
    for (const dir of readdirSync(root)) expect(readdirSync(join(root, dir))).toEqual([])
  })
  it('fails closed on rate limits, oversized manifests or inconsistent GitHub digests', async () => {
    const mismatch = { ...release, assets: [{ ...release.assets[0], digest: 'sha256:' + '0'.repeat(64) }, release.assets[1]] }
    const target = join(root, 'download')
    for (const responses of [[new Response('', { status: 403 })], [feed(release), new Response('x'.repeat(4097))],
      [feed(mismatch), new Response(raw)]]) {
      await expect(update.checkUpdate(installed, target, network(responses).get, testKey)).rejects.toThrow()
    }
    expect(existsSync(target)).toBe(false)
  })
})
