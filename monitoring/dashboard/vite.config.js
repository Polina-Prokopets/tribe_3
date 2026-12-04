import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'

// viteSingleFile собирает всё (JS + CSS) в один самодостаточный index.html,
// который открывается двойным кликом в браузере — без сервера и без интернета.
export default defineConfig({
  plugins: [react(), viteSingleFile()],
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
