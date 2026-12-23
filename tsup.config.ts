import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    server: 'src/server/index.ts',
    cli: 'src/cli/index.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  bundle: true,
  splitting: false,
  sourcemap: true,
  clean: false,
  external: ['electron'],
  banner: {
    js: '',
  },
});
