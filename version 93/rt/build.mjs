// Bundles the studio into static/mv/studio.js. Run from a folder that has node_modules (three, mediabunny, esbuild).
import esbuild from 'esbuild';
await esbuild.build({ entryPoints: ['studio.js'], bundle: true, format: 'esm', outfile: '../static/mv/studio.js', minify: true, target: 'es2022', logLevel: 'info', absWorkingDir: process.cwd(), nodePaths: [process.env.MB_MODULES || 'node_modules'] });
