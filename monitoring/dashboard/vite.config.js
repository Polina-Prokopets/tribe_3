import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'

// viteSingleFile собирает всё (JS + CSS) в один самодостаточный index.html.
export default defineConfig({
  plugins: [react(), viteSingleFile()],
  server: {
    proxy: {
      // В режиме разработки запросы /api уходят на бэкенд FastAPI —
      // так дашборд читает состояние без настройки CORS на бэкенде.
      '/api': 'http://127.0.0.1:8000',
    },
  },
  build: {
    target: 'es2015',
    assetsInlineLimit: 100000000,
    chunkSizeWarningLimit: 100000000,
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
})
