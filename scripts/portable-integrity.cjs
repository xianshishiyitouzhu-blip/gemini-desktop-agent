'use strict'
// Detect a partial extraction or changes made while the application was in use.
// This local check is not a signature. Check the published ZIP hash as well.
// Read default_app.asar as the same single file in Node and Electron.
const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

function portableDigest(root) {
  const hash = createHash('sha256')
  const buf = Buffer.alloc(128 * 1024)
  function visit(relative) {
    const p = path.join(root, relative)
    const info = fs.lstatSync(p)
    if (info.isSymbolicLink()) throw Error('Linked portable file: ' + relative)
    if (info.isDirectory()) {
      for (const f of fs.readdirSync(p).sort()) visit(relative + '/' + f)
      return
    }
    if (!info.isFile()) throw Error('Unexpected portable entry: ' + relative)
    hash.update(relative).update('\0').update(String(info.size)).update('\0')
    const fd = fs.openSync(p, 'r')
    try {
      let count
      while ((count = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, count))
    } finally { fs.closeSync(fd) }
  }
  for (const entry of ['out', 'resources', 'scripts', 'node_modules', 'runtime', 'package.json']) visit(entry)
  return hash.digest('hex')
}

function verify(root) {
  const expected = fs.readFileSync(path.join(root, 'runtime.sha256'), 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(expected) || portableDigest(root) !== expected) {
    throw Error('Incomplete or modified package. Extract the original release into a new folder.')
  }
}
module.exports = { portableDigest, verify }
