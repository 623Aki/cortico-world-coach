/**
 * Panel bundle: `src/webui/client.ts` → `dist/webui.js`.
 *
 * The two output names are fixed by `cortico.webUiClient`; the server assigns their URLs itself.
 *
 * No alias and no external for `cortico/*`: the browser side may only `import type` from the
 * framework, and those imports are erased at compile time. A "Could not resolve cortico/…" error
 * here means a runtime dependency slipped in — move it into this package instead of allowing it.
 */
import * as esbuild from 'esbuild';
import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const outdir = `${root}dist`;

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [{ in: `${root}src/webui/client.ts`, out: 'webui' }],
  outdir,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  minify: true,
  sourcemap: true,
  metafile: true,
});

for (const [path, info] of Object.entries(result.metafile.outputs)) {
  if (path.endsWith('.map')) continue;
  console.log(`${path.replace(/\\/g, '/')}  ${(info.bytes / 1024).toFixed(1)} KB`);
}
