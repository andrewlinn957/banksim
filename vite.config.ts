import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => ({
  base: mode === 'production' ? '/banksim/' : '/',
  plugins: [react()],
  server: { proxy: process.env.BANKSIM_LEADERBOARD_DEV === '1' ? {
    '/api/leaderboard': { target: 'http://127.0.0.1:' + (process.env.BANKSIM_LEADERBOARD_DEV_PORT ?? '3002'), rewrite: path => path.replace(/^\/api\/leaderboard/, '') },
  } : undefined },
  // Public UI and its Web Workers use identical portable transcendental maths.
  // Private evaluation and existing native unit/calibration tests remain unchanged.
  define: { __BANKSIM_PORTABLE_MATH__: mode === 'test' ? 'false' : 'true' },
  build: { rollupOptions: { output: { manualChunks: { charts: ['chart.js', 'react-chartjs-2'] } } } },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: [],
    includeSource: ['src/engine/simulationTestSuite.ts'],
    maxWorkers: 1,
  },
}));
