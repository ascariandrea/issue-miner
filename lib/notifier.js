import { spawnSync } from 'node:child_process';

export function notify({ title, message, sound = 'Glass' }) {
  if (process.env.ISSUE_MINER_NO_NOTIFY) return;
  if (process.platform !== 'darwin') {
    console.log(`[notify] ${title}: ${message}`);
    return;
  }
  const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name ${JSON.stringify(sound)}`;
  spawnSync('osascript', ['-e', script], { stdio: 'ignore' });
}
