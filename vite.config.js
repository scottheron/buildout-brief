import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Served at https://getbuildoutbrief.com/
export default defineConfig({
  base: '/',
  plugins: [react()],
});
