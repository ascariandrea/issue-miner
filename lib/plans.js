import { resolve } from 'node:path';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { STATE_DIR } from './config.js';

const PLANS_DIR = resolve(STATE_DIR, 'plans');

export function planPath(identifier) {
  if (!existsSync(PLANS_DIR)) mkdirSync(PLANS_DIR, { recursive: true });
  return resolve(PLANS_DIR, `${identifier}.md`);
}

export function readPlan(identifier) {
  const p = planPath(identifier);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}
