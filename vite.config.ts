import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// The emulator page runs QEMU compiled to wasm on threads over shared
// memory, so the pages must be cross-origin isolated (SharedArrayBuffer).
// "credentialless" keeps the Google Fonts stylesheet loading.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

export default defineConfig({
  server: { headers: isolation },
  preview: { headers: isolation },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        emu: resolve(__dirname, 'emu.html'),
      },
    },
  },
});
