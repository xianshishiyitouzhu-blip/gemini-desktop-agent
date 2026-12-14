'use strict'
// Builds a transportable Windows ZIP from the frozen source build. No home
// directory, .git, browser partition, installed profile or arbitrary .gda files.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { portableDigest } = require('./portable-integrity.cjs')
const { join } = path
const root = path.resolve(__dirname, '..')
const metadata = require('../package.json')
const read = file => fs.readFileSync(file, 'utf8')
const write = (file, data) => fs.writeFileSync(file, data, { flag: 'wx' })
const mkdir = file => fs.mkdirSync(file, { recursive: true })
const json = file => JSON.parse(read(file))
const safe = (parent, file) => {
  const rel = path.relative(parent, file)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
function run(cwd, file, args) {
  const proc = spawnSync(file, args, { cwd, stdio: 'inherit', windowsHide: true, timeout: 240000 })
  if (proc.error) throw proc.error
  assert.equal(proc.status, 0, path.basename(file) + ' failed')
}
function copy(input, output, skip = () => false) {
  const item = fs.lstatSync(input)
  if (item.isDirectory()) {
    mkdir(output)
    for (const f of fs.readdirSync(input).sort()) {
      if (!skip(f)) copy(join(input, f), join(output, f), skip)
    }
  } else {
    assert(item.isFile(), 'Not a regular release file: ' + input)
    mkdir(path.dirname(output))
    fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL)
  }
}

assert.equal(process.platform, 'win32')
assert.equal(process.arch, 'x64')
assert(/^[0-9][a-z0-9.-]+$/i.test(metadata.version))
const release = join(root, 'release')
mkdir(release)
assert(!fs.lstatSync(release).isSymbolicLink())
const outfile = 'Gemini-Desktop-Agent-' + metadata.version + '-win-x64.zip'
const zip = join(release, outfile)
assert(!fs.existsSync(zip), 'Already built. Move the previous ZIP aside before rebuilding.')
const staging = fs.mkdtempSync(join(release, 'build-'))
const input = join(staging, 'locked')
const bundle = join(staging, 'GeminiAgent')
const app = join(bundle, 'app')
const cmd = join(process.env.SystemRoot, 'System32', 'cmd.exe')
const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
run(root, process.execPath, ['scripts/ensure-desktop.cjs', '--check'])
for (const f of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) copy(join(root, f), join(input, f))
// A flat, fresh, no-script install prevents pnpm junctions or workstation
// package manager metadata from leaking into an extracted application.
run(input, cmd, ['/d', '/c', 'pnpm.cmd install --prod --frozen-lockfile --offline --ignore-scripts --node-linker=hoisted'])
const modules = join(input, 'node_modules')
const notices = []
function collect(dir) {
  const info = json(join(dir, 'package.json'))
  const licenses = fs.readdirSync(dir).filter(f => /^(copying|licen[cs]e|notice|thirdpartynotices)/i.test(f) &&
    fs.lstatSync(join(dir, f)).isFile())
  let body = licenses.map(f => read(join(dir, f)).trim()).join('\n\n')
  if (!body && ['fastdom', 'strictdom'].includes(info.name)) {
    const text = read(join(dir, 'README.md'))
    body = text.slice(text.lastIndexOf('(The MIT License)')).trim()
  }
  assert(body.length > 40, 'Review license: ' + info.name)
  notices.push(info.name + ' ' + info.version + ' — ' + info.license + '\n\n' + body)
}
function collectAll(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue
    const pkg = join(dir, name)
    assert(fs.lstatSync(pkg).isDirectory(), 'Expected a package folder')
    if (name.startsWith('@')) { collectAll(pkg); continue }
    collect(pkg)
    collectAll(join(pkg, 'node_modules'))
  }
}
collectAll(modules)
const installed = new Set()
function install(name, from, optional) {
  assert(/^(@[\w.-]+\/)?[\w.-]+$/.test(name) && name !== '..' && name !== '.')
  let pkg
  for (let p = from; p === input || safe(input, p); p = path.dirname(p)) {
    const target = join(p, 'node_modules', name)
    if (fs.existsSync(join(target, 'package.json'))) { pkg = target; break }
  }
  if (optional && !pkg) return
  assert(pkg && safe(modules, pkg), 'Dependency not in locked install: ' + name)
  if (installed.has(pkg)) return
  installed.add(pkg)
  const info = json(join(pkg, 'package.json'))
  copy(pkg, join(app, path.relative(input, pkg)), f =>
    f === 'node_modules' || f.startsWith('.') || f.endsWith('.map') || /^(test|tests|__tests__|examples)$/.test(f))
  for (const child of Object.keys(info.dependencies || {})) install(child, pkg, !!info.optionalDependencies?.[child])
  for (const child of Object.keys(info.optionalDependencies || {})) install(child, pkg, true)
  for (const child of Object.keys(info.peerDependencies || {})) install(child, pkg, !!info.peerDependenciesMeta?.[child]?.optional)
}
// UI dependencies are already bundled by Vite. Include their licenses but not
// a second copy of the packages. Preserve the main process's external imports.
for (const name of ['@modelcontextprotocol/sdk', 'diff', 'iconv-lite', 'ws', 'yaml', 'zod']) install(name, input, false)
const typescript = fs.realpathSync.native(join(root, 'node_modules/typescript'))
collect(typescript)
copy(typescript, join(app, 'node_modules/typescript'))
const runtime = fs.realpathSync.native(join(root, 'node_modules/electron/dist'))
assert.equal(read(join(runtime, 'version')).trim().replace(/^v/, ''), metadata.devDependencies.electron)
copy(runtime, join(app, 'runtime'))
for (const f of ['out/main', 'out/preload', 'out/renderer', 'resources/prompts',
  'scripts/desktop-session.cjs', 'scripts/portable-integrity.cjs', 'scripts/release-update.cjs', 'scripts/test-workbench.cjs',
  'scripts/maintenance.txt', 'scripts/recovery.txt']) {
  copy(join(root, f), join(app, f))
}
const { name, version, main, type } = metadata
write(join(app, 'package.json'), JSON.stringify({ name, version, main, type, private: true }, null, 2) + '\n')
copy(join(root, 'scripts/Start.cmd'), join(bundle, 'Start.cmd'))
copy(join(root, 'scripts/Maintenance.cmd'), join(bundle, 'Maintenance.cmd'))
copy(join(root, 'scripts/Portable.txt'), join(bundle, 'README.txt'))
copy(join(root, 'LICENSE.md'), join(bundle, 'LICENSE.md'))
write(join(bundle, 'THIRD-PARTY-NOTICES.txt'), 'Electron and Chromium: app/runtime/LICENSE and LICENSES.chromium.html\n\n' +
  notices.sort().join('\n\n----------------------------------------\n\n') + '\n')
write(join(app, 'runtime.sha256'), portableDigest(app) + '\n')
const smoke = spawnSync(cmd, ['/d', '/c', 'Start.cmd --self-test'], {
  cwd: bundle, encoding: 'utf8', windowsHide: true, timeout: 120000,
  env: { ...process.env, APPDATA: join(staging, 'check-home'), LOCALAPPDATA: join(staging, 'check-local') }
})
if (smoke.error) throw smoke.error
assert(smoke.status === 0 && smoke.stdout.includes('PASS Windows bundle:'),
  'Bundle self-test did not confirm success: ' + smoke.status + ' ' + smoke.stderr.slice(0, 700))
console.log(smoke.stdout.trim())
run(staging, tar, ['-a', '-cf', outfile, 'GeminiAgent'])
const archive = join(staging, outfile)
const sum = createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
assert(!fs.existsSync(zip))
fs.renameSync(archive, zip)
write(zip + '.sha256', sum + '  ' + outfile + '\n')
console.log('PASS Windows ZIP:', outfile, 'SHA-256', sum, 'runtime packages:', installed.size + 1)
