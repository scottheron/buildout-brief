import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Served at https://scottheron.github.io/buildout-brief/
export default defineConfig({
  base: '/buildout-brief/',
  plugins: [react()],
});
