import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'

/**
 * Production-only Content-Security-Policy for the app window. Model output is rendered as HTML, so
 * even if something slips past the Markdown sanitizer it cannot load remote scripts, post data to
 * other hosts or pull remote images. Inline scripts are allowed only by hash (the theme bootstrap).
 * Dev builds skip it: Vite's HMR client needs inline scripts and websockets.
 */
function rendererCspPlugin(): Plugin {
  return {
    name: 'gda-renderer-csp',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const inlineHashes = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
          .map((m) => m[1] ?? '')
          .filter((body) => body.trim().length > 0)
          .map((body) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`)
        const policy = [
          "default-src 'self'",
          ["script-src 'self'", ...inlineHashes].join(' '),
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob: file:",
          "media-src 'self' data: blob: file:",
          "font-src 'self' data:",
          "connect-src 'self'",
          "object-src 'none'",
          "frame-src 'none'",
          "base-uri 'none'",
          "form-action 'none'"
        ].join('; ')
        return html.replace(/<head>/i, `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`)
      }
    }
  }
}

export default defineConfig({
  main: {
    // typescript is a dev dependency, but the syntax check after each edit loads it at run time (the
    // app runs from this folder, so node_modules is there); bundling it would add ~9 MB to main
    plugins: [externalizeDepsPlugin({ include: ['typescript'] })],
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@main': resolve('src/main')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: {
          uiPreload: resolve(__dirname, 'src/preload/uiPreload.ts'),
          geminiWebPreload: resolve(__dirname, 'src/preload/geminiWebPreload.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@renderer': resolve('src/renderer')
      }
    },
    plugins: [react(), tailwindcss(), rendererCspPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html')
        }
      }
    }
  }
})
