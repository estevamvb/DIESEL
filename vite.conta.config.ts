import { copyFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// Tela de entrada: compilada à parte, para ficar fora da área protegida e
// não aparecer na versão do GitHub Pages.
export default defineConfig({
  root: 'conta',
  base: '/conta/',
  publicDir: false,
  build: { outDir: '../dist-cloudflare/conta', emptyOutDir: true },
  plugins: [
    {
      name: 'cabecalhos-de-seguranca',
      closeBundle: () => copyFileSync('conta/_headers', 'dist-cloudflare/_headers'),
    },
  ],
});
