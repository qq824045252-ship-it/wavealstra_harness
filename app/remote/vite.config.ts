import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: { port: 3353 },
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('../../src/shared', import.meta.url)),
    },
  },
})
