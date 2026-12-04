import { copyFile, mkdir } from 'node:fs/promises';
await mkdir('dist/server',{recursive:true});
await copyFile('src/server/export-worker.mjs','dist/server/export-worker.mjs');
