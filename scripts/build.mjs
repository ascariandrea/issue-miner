// `pnpm build`: compile lib/, tui/ and adapters/command/ into dist/ from scratch, then stamp it
// (bin/launch.js warns when the source is newer than the stamp).
import { rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
rmSync(new URL('dist', root), { recursive: true, force: true });
const tsc = fileURLToPath(new URL('node_modules/.bin/tsc', root));
const res = spawnSync(tsc, ['-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });
if (res.status !== 0) process.exit(res.status ?? 1);
writeFileSync(new URL('dist/.build-stamp', root), `${new Date().toISOString()}\n`);
