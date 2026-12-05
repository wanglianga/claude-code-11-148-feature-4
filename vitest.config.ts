import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test-setup.ts'],
    // 递归括号列表 200 元素的稠密共享森林会占用数百 MB；给测试进程更高堆上限
    poolOptions: {
      forks: { execArgv: ['--max-old-space-size=4096'], maxForks: 1, minForks: 1 },
    },
    testTimeout: 120_000,
  },
});
