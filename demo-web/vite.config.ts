import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Demo 1 page. Started from ~/git/relate examples/wasm-playground at b59d211 (its config, trimmed):
// the wasm bundle is a copy of the release pkg/ in src/wasm/, served on 127.0.0.1:5173 only.
export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: 5173, strictPort: true },
  build: { sourcemap: false, chunkSizeWarningLimit: 10000 },
  worker: { format: 'es' },
  optimizeDeps: {
    include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', '@neo4j-nvl/base', '@neo4j-nvl/interaction-handlers',
      // CJS dependencies of NVL that need the optimizer's default-export shim (list from the playground's config)
      'bin-pack', '@neo4j-bloom/dagre', 'graphlib', 'cytoscape', 'cytoscape-cose-bilkent', 'workerpool', 'lodash.debounce'],
    exclude: ['@neo4j-nvl/layout-workers'],
  },
})
