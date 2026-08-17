import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // tsc build 会把 src 下测试编译进 dist/，默认 include 会重复执行陈旧副本
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
})
