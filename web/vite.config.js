import { defineConfig } from 'vite';

// `vite build` makes the website (GitHub Pages). `vite build --mode claude` makes the
// Claude.ai edition in dist-claude/: no fal.ai, Claude through the viewer's plan, and no
// page CSP of our own (Claude.ai applies its own, which blocks every outside host).
export default defineConfig(({ mode }) => ({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000, outDir: mode === 'claude' ? 'dist-claude' : 'dist' },
  optimizeDeps: { exclude: ['manifold-3d'] },
  plugins: mode === 'claude' ? [{
    name: 'claude-ai-page',
    transformIndexHtml(html) {
      return html
        .replace(/\s*<!-- Pages served by GitHub[\s\S]*?-->\s*<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
        .replace('<title>Forge3D</title>', '<title>Forge3D</title>\n  <meta name="claude:search" content="Forge3D: a 3D-printing model editor. Import a GLB or STL model, see it in 3D with orbit, zoom and wireframe, then describe changes in plain language (resize, repair, hollow, split) and Claude edits the mesh. Export a print-ready STL." />');
    },
  }] : [],
}));
