// Launch from the current checkout. Do not trust just the timestamp of the main process:
// a stopped build can leave it up-to-date with missing preload or renderer chunks.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const inputs = ['src', 'resources', 'electron.vite.config.ts', 'tsconfig.json', 'package.json', 'pnpm-lock.yaml']
const bins = ['out/main/index.cjs', 'out/preload/uiPreload.cjs', 'out/preload/geminiWebPreload.cjs', 'out/renderer/index.html']
const marker = '.gda/desktop-build.sha256'
const lock = '.gda/desktop-build.lock'

function digest(paths) {
  const hash = createHash('sha256')
  function visit(file) {
    const stat = fs.lstatSync(file)
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(path.join(file, child))
    } else if (stat.isFile()) {
      hash.update(file).update('\0').update(String(stat.size)).update('\0').update(fs.readFileSync(file))
    }
  }
  paths.forEach(visit)
  return hash.digest('hex')
}

function builtFiles() {
  for (const file of bins) if (!fs.statSync(file).size) throw new Error('空的构建文件：' + file)
  const html = fs.readFileSync('out/renderer/index.html', 'utf8')
  const assets = [...html.matchAll(/(?:src|href)="\.\/(assets\/[\w.-]+)"/g)].map(m => m[1])
  if (!assets.some(a => a.endsWith('.js')) || !assets.some(a => a.endsWith('.css')) ||
      assets.some(a => !fs.statSync(path.join('out/renderer', a)).size)) {
    throw new Error('界面资源不完整。')
  }
  return digest(['out/main', 'out/preload', 'out/renderer'])
}

function claimBuild() {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
    return true
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    const owner = Number(fs.readFileSync(lock, 'utf8'))
    // A second double-click during a build must not start a second writer.
    if (Number.isSafeInteger(owner) && owner > 0) {
      try { process.kill(owner, 0); return false } catch (err) {
        if (err.code !== 'ESRCH') return false
      }
    } else if (Date.now() - fs.statSync(lock).mtimeMs < 30000) return false
    fs.unlinkSync(lock)
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
    return true
  }
}

function main() {
  process.chdir(root)
  const before = digest(inputs)
  let ready = false
  try { ready = fs.readFileSync(marker, 'utf8') === before + ':' + builtFiles() } catch { /* first run or interrupted build */ }
  if (ready) return
  if (process.argv.includes('--check')) throw new Error('客户端需要构建。')
  fs.mkdirSync('.gda', { recursive: true })
  if (!claimBuild()) {
    console.log('[Gemini Desktop Agent] 正在构建，请等待已打开的启动窗口。')
    process.exitCode = 2
    return
  }
  const next = marker + '.' + process.pid + '.tmp'
  try {
    console.log('[Gemini Desktop Agent] 正在构建客户端…')
    const cli = path.join(path.dirname(require.resolve('electron-vite/package.json')), 'bin', 'electron-vite.js')
    const result = spawnSync(process.execPath, [cli, 'build'], { stdio: 'inherit', windowsHide: true })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('构建失败，请检查上面的错误。')
    if (digest(inputs) !== before) throw new Error('构建时源文件有变动，请重新启动。')
    fs.writeFileSync(next, before + ':' + builtFiles())
    fs.renameSync(next, marker)
  } finally {
    fs.rmSync(next, { force: true })
    fs.rmSync(lock, { force: true })
  }
}

try { main() } catch (err) {
  console.error('[Gemini Desktop Agent] ' + err.message)
  process.exitCode = 1
}
