import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // Caminho relativo: funciona em qualquer endereço do GitHub Pages.
  base: './',
  plugins: [react()],
});
