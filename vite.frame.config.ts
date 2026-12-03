import { defineConfig } from 'vite';

/**
 * The script that draws dashboards inside the sandboxed frame: one classic
 * script (frame.js) and one stylesheet (frame.css). Fonts stay as separate
 * files so the browser only downloads the subsets it needs.
 */
export default defineConfig({
  publicDir: false,
  base: './',
  build: {
    outDir: 'dist/web/frame',
    emptyOutDir: true,
    assetsDir: '.',
    cssCodeSplit: false,
    rollupOptions: {
      input: 'web/frame/runtime.ts',
      output: {
        format: 'iife',
        entryFileNames: 'frame.js',
        assetFileNames: (asset) => (asset.names?.some((n) => n.endsWith('.css')) ? 'frame.css' : '[name]-[hash][extname]'),
      },
    },
  },
});
