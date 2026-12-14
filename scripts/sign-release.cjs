'use strict'
// Maintainer-only Windows helper. Not included in the portable application.
// This signs a distribution manifest, NOT Windows executables or a certificate.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const assert = require('node:assert/strict')

function protect(operation, input) {
  if (!['Protect', 'Unprotect'].includes(operation)) throw Error('Invalid operation.')
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  // Binary pipes only. Never pass key bytes through arguments, env or text output.
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$m=New-Object IO.MemoryStream',
    '[Console]::OpenStandardInput().CopyTo($m)',
    '$b=$m.ToArray()',
    '$r=[Security.Cryptography.ProtectedData]::' + operation +
      '($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::OpenStandardOutput().Write($r,0,$r.Length)',
    '[Array]::Clear($r,0,$r.Length)',
    '[Array]::Clear($b,0,$b.Length)',
    '$m.Dispose()'
  ].join(';')
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script],
    { input, windowsHide: true, timeout: 15000, maxBuffer: 8192 })
  if (result.status !== 0 || !result.stdout?.length) throw Error('Windows account protection failed.')
  return result.stdout
}

const publicBytes = key => key.export({ type: 'spki', format: 'der' }).toString('base64')

async function main() {
  assert(process.platform === 'win32' && process.env.LOCALAPPDATA, 'A Windows publisher profile is required.')
  const dir = path.join(process.env.LOCALAPPDATA, 'GeminiDesktopAgentPublisher')
  const file = path.join(dir, 'signing-v1.dpapi')
  const cmd = process.argv[2]
  assert(process.argv.length === 3 && ['--init', '--public', '--sign'].includes(cmd), 'Use --init, --public or --sign.')
  if (cmd === '--init') {
    assert(!fs.existsSync(dir), 'Refusing to replace an existing publisher directory.')
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
    const material = privateKey.export({ type: 'pkcs8', format: 'der' })
    try {
      const sealed = protect('Protect', material)
      const check = protect('Unprotect', sealed)
      try {
        if (!check.equals(material)) throw Error('Publisher self-test failed.')
      } finally { check.fill(0) }
      fs.mkdirSync(dir)
      fs.writeFileSync(file, sealed, { flag: 'wx', flush: true })
    } finally { material.fill(0) }
    console.log('Publisher public key (Ed25519, SPKI):', publicBytes(publicKey))
    return
  }
  const stat = fs.lstatSync(file)
  assert(stat.isFile() && stat.size <= 4096 && !fs.lstatSync(dir).isSymbolicLink(), 'Invalid publisher key store.')
  const material = protect('Unprotect', fs.readFileSync(file))
  let privateKey
  try { privateKey = crypto.createPrivateKey({ key: material, type: 'pkcs8', format: 'der' }) }
  finally { material.fill(0) }
  const publicKey = crypto.createPublicKey(privateKey)
  if (cmd === '--public') {
    console.log('Publisher public key (Ed25519, SPKI):', publicBytes(publicKey))
    return
  }
  const { pinnedKey, metadata, assetName, payload, hashZip, verifyZip } = require('./release-update.cjs')
  assert(publicBytes(publicKey) === pinnedKey, 'Not the pinned publisher. No file signed.')
  const { version } = require('../package.json')
  const root = path.resolve(__dirname, '../release')
  const zip = path.join(root, assetName(version))
  const out = zip + '.json'
  assert(!fs.existsSync(out) && !fs.lstatSync(root).isSymbolicLink(), 'Check the output directory and existing manifests.')
  const { size, sha256 } = await hashZip(zip)
  const expected = fs.readFileSync(zip + '.sha256', 'utf8').trim()
  assert.equal(expected, sha256 + '  ' + path.basename(zip), 'Packaging digest does not match.')
  const info = metadata(version, size, sha256)
  const signature = crypto.sign(null, payload(info), privateKey).toString('base64')
  const signed = JSON.stringify({ ...info, signature }, null, 2) + '\n'
  await verifyZip(zip, signed, version)
  fs.writeFileSync(out, signed, { flag: 'wx', flush: true })
  console.log('Signed and verified:', path.basename(out), sha256)
}

main().catch(e => { console.error(e.message); process.exitCode = 1 })
