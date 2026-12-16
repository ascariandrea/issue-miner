// The bin/ entry points load the compiled code in dist/ (`pnpm build`). They keep their paths:
// agent sessions started by an older issue-miner call bin/issue-miner.js when they end.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STAMP = new URL('../dist/.build-stamp', import.meta.url);
const SOURCES = ['lib', 'tui', 'adapters/command'];

/** In a checkout, the newest source file is newer than the last build: dist/ runs old code. */
function staleBuild() {
  if (!existsSync(new URL('../lib', import.meta.url))) return false; // an install: dist/ only
  const built = statSync(STAMP).mtimeMs;
  const newer = (dir) => readdirSync(dir, { withFileTypes: true }).some((e) => {
    const p = `${dir}/${e.name}`;
    return e.isDirectory() ? newer(p) : /\.(m?[jt]s)$/.test(e.name) && statSync(p).mtimeMs > built;
  });
  return SOURCES.some((d) => existsSync(`${ROOT}${d}`) && newer(`${ROOT}${d}`));
}

export async function launch(entry) {
  process.setSourceMapsEnabled(true); // stack traces (and the error log) point at the source
  const main = new URL(`../dist/${entry}`, import.meta.url);
  if (!existsSync(main) || !existsSync(STAMP)) {
    console.error(`issue-miner is not built: run \`pnpm build\` in ${ROOT}`);
    process.exit(1);
  }
  if (!process.env.ISSUE_MINER_NO_STALE_CHECK && staleBuild()) console.error(`issue-miner: dist/ is older than the source — run \`pnpm build\` in ${ROOT}`);
  await import(main.href);
}
