// Append new entries; never remove an engine while its public saves are supported.
export const REPLAY_ENGINE_ARCHIVES: Readonly<Record<string, { commit: string; file: string }>> = {
  'banksim-portable-math-v1': {
    commit: '110aa4afe8c51ad224b2a5d814e1567abe859f50',
    file: 'banksim-portable-math-v1.js',
  },
  'banksim-contracts-v2': {
    commit: '2a525cd00345434110b876ac3ae05af64bd404dc',
    file: 'banksim-contracts-v2.js',
  },
  'banksim-funding-v3': {
    commit: '85505a40f8a5e550bae7685dbff343729a46cdef',
    file: 'banksim-funding-v3.js',
  },
  'banksim-equity-v4': {
    commit: '697268ca317810c59d1803ed933065aef96bc66e',
    file: 'banksim-equity-v4.js',
  },
  'banksim-funding-v5': {
    commit: 'a4c6644a3dc9b976d2b862749428783f751544fb',
    file: 'banksim-funding-v5.js',
  },
  'banksim-iltr-v6': { commit: '8b06f1f87c9f386f0d627e5237267e5bda194b5d', file: 'banksim-iltr-v6.js' },
};
