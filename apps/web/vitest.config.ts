import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

// Node 25+ ships its own global `localStorage`, which is undefined unless
// --localstorage-file is given. It shadows jsdom's, so zustand's persist
// middleware gets no storage. Turn Node's off in the test workers. The flag
// only exists on Node 22+, and older Nodes reject unknown flags.
const nodeMajor = Number(process.versions.node.split('.')[0]);
const workerExecArgv = nodeMajor >= 22 ? ['--no-experimental-webstorage'] : [];

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'jsdom',
    pool: 'forks',
    poolOptions: { forks: { execArgv: workerExecArgv } },
    setupFiles: ['./src/test/setup.ts'],
    include: [
      'src/**/*.{test,spec}.{ts,tsx}',
      'store-tests/**/*.{test,spec}.ts',
    ],
    coverage: {
      reporter: ['text', 'json', 'html'],
      include: [
        'src/store/**',
        'src/hooks/**',
      ],
    },
  },
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
});
