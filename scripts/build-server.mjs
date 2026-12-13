import { build } from 'esbuild';

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
};

await Promise.all([
  build({
    ...common,
    entryPoints: ['server/index.ts'],
    outfile: 'dist-server/index.js',
  }),
  build({
    ...common,
    entryPoints: ['server/scorerWorker.ts'],
    outfile: 'dist-server/scorerWorker.js',
  }),
]);

console.log('Built server bundles: dist-server/index.js, dist-server/scorerWorker.js');
