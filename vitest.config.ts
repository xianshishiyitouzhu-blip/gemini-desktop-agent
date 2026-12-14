import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// Windows runners can expose TEMP as an 8.3 alias. Use the actual directory
// for all fixtures so that no-redirect checks do not flag the fixture itself.
const windowsTemp = process.platform === 'win32' ? realpathSync.native(tmpdir()) : undefined

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@main': resolve(__dirname, 'src/main'),
      '@renderer': resolve(__dirname, 'src/renderer')
    }
  },
  test: {
    environment: 'node',
    env: windowsTemp ? { TEMP: windowsTemp, TMP: windowsTemp } : {},
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    testTimeout: 30000
  }
})
