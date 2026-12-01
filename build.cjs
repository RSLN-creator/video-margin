'use strict';
const path = require('node:path');
const { buildSync } = require('esbuild');

buildSync({
  absWorkingDir: __dirname,
  entryPoints: ['main.js'],
  outfile: path.join(__dirname, 'dist.main.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  external: ['obsidian', 'electron', '@electron/remote'],
  legalComments: 'inline',
  logLevel: 'info',
});
