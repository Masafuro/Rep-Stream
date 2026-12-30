import { build } from 'esbuild';

await build({
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
  entryPoints: ['server/index.ts'],
  outfile: 'dist-server/index.js',
});

console.log('Built server bundle: dist-server/index.js');
