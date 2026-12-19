import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const devProxy = {
  '/auth': { target: 'http://127.0.0.1:8085', changeOrigin: true },
  '/api': { target: 'http://127.0.0.1:8085', changeOrigin: true, rewrite: (path: string) => path.replace(/^\/api/, '') },
  '^/file/[^/+]+/raw$': { target: 'http://127.0.0.1:8085', changeOrigin: true },
}

export default defineConfig({
  plugins: [vue()],
  worker: {
    format: 'es',
  },
  server: {
    port: 5173,
    proxy: devProxy,
  },
  preview: {
    port: 4173,
    proxy: devProxy,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    minify: 'oxc',
    cssMinify: 'lightningcss',
    cssCodeSplit: true,
    sourcemap: false,
    reportCompressedSize: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-fflate',
              test: /node_modules[\\/]fflate/,
              priority: 20,
            },
            {
              name: 'vendor-vue',
              test: /node_modules[\\/](vue|vue-router|pinia|@vue)[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
})
