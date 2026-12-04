/**
 * Purpose: builds the whole Stress Analyst site for Vercel in its Build Output format (.vercel/output), so the page and
 *   its chat backend deploy together from this repo.
 * Owns: the knowledge embedding cache (built once here, never on a user's request), the bundled chat function, the static
 *   page, and the routing (files and the function first, then the single-page app).
 * Notes: Run by `npm run vercel-build`. Needs OPENROUTER_API_KEY at build time for the embedding cache; without it the
 *   build still succeeds and the analyst answers without reference excerpts (the build log says so).
 */
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

import { build } from 'esbuild';

const root = process.cwd();
const output = path.join(root, '.vercel', 'output');
const fn = path.join(output, 'functions', 'api', 'stress-analyst', 'chat.func');

rmSync(output, { recursive: true, force: true });

if (process.env.OPENROUTER_API_KEY?.trim()) {
  const { buildKnowledgeCache } = await import('../src/server/knowledgeBase.ts');
  try {
    const result = await buildKnowledgeCache();
    console.log(`[vercel-build] Knowledge cache: ${result.chunks} chunks (${result.reused ? 'reused' : 'embedded now'}).`);
  } catch (error) {
    // A failed embedding call should not take the whole site down; the analyst still answers, without reference excerpts.
    console.warn('[vercel-build] WARNING: the knowledge cache could not be built, so answers will have no reference excerpts:', error);
  }
} else {
  console.warn('[vercel-build] OPENROUTER_API_KEY is not set: no knowledge cache, and the analyst cannot answer until it is.');
}

execSync('npm run build', { stdio: 'inherit' });
cpSync(path.join(root, 'dist'), path.join(output, 'static'), { recursive: true });

mkdirSync(fn, { recursive: true });
await build({
  entryPoints: [path.join(root, 'src', 'server', 'vercel', 'chatFunction.ts')],
  outfile: path.join(fn, 'index.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: 'info',
});
cpSync(path.join(root, 'knowledge'), path.join(fn, 'knowledge'), { recursive: true });
if (existsSync(path.join(root, '.cache'))) {
  cpSync(path.join(root, '.cache'), path.join(fn, '.cache'), { recursive: true });
}
writeFileSync(
  path.join(fn, '.vc-config.json'),
  JSON.stringify(
    {
      runtime: 'nodejs22.x',
      handler: 'index.mjs',
      launcherType: 'Nodejs',
      shouldAddHelpers: false,
      supportsResponseStreaming: true,
      maxDuration: 300,
    },
    null,
    2,
  ),
);

writeFileSync(
  path.join(output, 'config.json'),
  JSON.stringify({ version: 3, routes: [{ handle: 'filesystem' }, { src: '/(.*)', dest: '/index.html' }] }, null, 2),
);
console.log('[vercel-build] Wrote .vercel/output (static page + /api/stress-analyst/chat).');
