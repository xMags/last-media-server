import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In development the console runs on Vite and talks to a server on 4810.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:4810', '/health': 'http://127.0.0.1:4810' },
  },
  build: { outDir: 'dist', assetsDir: 'assets', sourcemap: false },
})
