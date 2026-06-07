import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Cartographer client dev server. elkjs ships a web worker bundle; nothing
// special is needed beyond the React plugin. We pin a stable dev port so the
// hook/ingestor docs can reference a known URL.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5273,
    host: true,
  },
  // elkjs/lib/elk.bundled.js is a big single file; pre-bundling it keeps HMR snappy.
  optimizeDeps: {
    include: ['elkjs/lib/elk.bundled.js'],
  },
});
