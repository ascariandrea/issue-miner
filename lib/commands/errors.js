import chalk from 'chalk';
import { collectErrors, groupErrors, readAcks, ackErrors } from '../errors.js';

const SPAN = { h: 3600_000, d: 86_400_000 };
/** "24h", "7d" → ISO of that long ago (default 7 days). */
function sinceOf(arg, now = Date.now()) {
  const m = /^(\d+)([hd])$/.exec(arg ?? '7d');
  if (!m) throw new Error(`--since takes e.g. 24h or 7d, not "${arg}"`);
  return new Date(now - Number(m[1]) * SPAN[m[2]]).toISOString();
}
const flag = (args, name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const hhmm = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * issue-miner errors [--since 7d] [--all] [--json]   errors by kind, newest first
 * issue-miner errors ack <sig…> | --all-shown         hide kinds until they happen again
 */
export async function cmdErrors(args) {
  const since = sinceOf(flag(args, '--since') ?? '7d');
  const groups = groupErrors(collectErrors({ since }), { acks: readAcks(), all: args.includes('--all') });
  if (args[0] === 'ack') {
    const sigs = args.includes('--all-shown') ? groups.map((g) => g.sig) : args.slice(1).filter((a) => !a.startsWith('--'));
    if (!sigs.length) throw new Error('Usage: issue-miner errors ack <sig…> | --all-shown');
    ackErrors(sigs);
    console.log(`${sigs.length} kind(s) acknowledged: hidden until they happen again.`);
    return;
  }
  if (args.includes('--json')) { console.log(JSON.stringify(groups, null, 2)); return; }
  if (!groups.length) { console.log(chalk.green(`No errors since ${hhmm(since)}.`)); return; }
  console.log(chalk.bold(`${groups.length} kind(s) of error since ${hhmm(since)} (newest first):\n`));
  for (const g of groups) {
    console.log(`${chalk.red(`${g.count}×`)} ${chalk.bold(g.sig)}`);
    console.log(chalk.dim(`   ${g.sources.join(', ')} · first ${hhmm(g.first)} · last ${hhmm(g.last)}${g.ids.length ? ` · ${g.ids.slice(-6).join(' ')}` : ''}${g.cmd ? ` · issue-miner ${g.cmd}` : ''}`));
    console.log(`   ${g.sample.slice(0, 300)}`);
    if (g.stack) console.log(chalk.dim(g.stack.split('\n').slice(1, 4).map((l) => `   ${l.trim()}`).join('\n')));
    console.log('');
  }
  console.log(chalk.dim('Fixed one? `issue-miner errors ack "<kind>"` hides it until it happens again.'));
}
