import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const apiTarget =
  process.env.VITE_PROXY_TARGET ?? process.env.EPS_API_TARGET ?? 'http://127.0.0.1:9434'

const proxy = {
  '/api': { target: apiTarget, changeOrigin: true },
  '/webhook': { target: apiTarget, changeOrigin: true },
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
    proxy,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: false,
    proxy,
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 2200,
  },
})
