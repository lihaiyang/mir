import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {
    // @agentclientprotocol/sdk 与 zod 是 ESM-only，放在 devDependencies 由 vite 打包进主进程产物，
    // @tencent-connect/qqbot-nodejs 同样是 ESM-only，这里显式 exclude 让 vite 打包进主进程，
    // 避免 CJS 主进程在运行时 require 一个 ESM 包（详见 docs/acp-client.md）。
    plugins: [externalizeDepsPlugin({ exclude: ['@tencent-connect/qqbot-nodejs'] })],
    resolve: {
      alias: {
        '@main': resolve('src/main'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        external: ['bufferutil', 'utf-8-validate'],
        // 主入口 bootstrap.ts 作为不可热更的极简壳，负责校验并加载热更版或内置 index.js；
        // 其余入口：index.ts（主进程业务）、agent/index.ts（内置 Agent）、assistant-mcp/index.ts（MCP 垫片）。
        input: {
          bootstrap: resolve('src/main/bootstrap.ts'),
          index: resolve('src/main/index.ts'),
          'agent/index': resolve('src/agent/index.ts'),
          'assistant-mcp/index': resolve('src/assistant-mcp/index.ts')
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
          index: resolve('src/preload/index.ts'),
          webview: resolve('src/preload/webview.ts')
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [vue({
      template: {
        compilerOptions: {
          isCustomElement: (tag) => tag === 'webview'
        }
      }
    })],
    build: {
      rollupOptions: {
        output: {
          // 稳定拆分重型第三方 vendor，使 MIR 自身业务代码独立成轻量核心 chunk，
          // 便于热更新只下发业务 core 包，vendor 未变时客户端 0 字节复用。
          manualChunks(id) {
            if (!id.includes('node_modules')) return
            if (id.includes('/monaco-editor/')) return 'vendor-monaco'
            if (id.includes('/@xterm/')) return 'vendor-xterm'
            if (
              id.includes('/vue/') ||
              id.includes('/@vue/') ||
              id.includes('/pinia/') ||
              id.includes('/vue-i18n/') ||
              id.includes('/@intlify/') ||
              id.includes('/@vueuse/')
            ) {
              return 'vendor-vue'
            }
            if (id.includes('/markdown-it/') || id.includes('/linkify-it/') || id.includes('/mdurl/') || id.includes('/uc.micro/') || id.includes('/entities/')) {
              return 'vendor-markdown'
            }
            return 'vendor-misc'
          }
        }
      }
    }
  }
})
