import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { STATE_DIR, PKG_ROOT } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const AGENT_BIN = resolve(__dirname, '..', 'bin', 'issue-miner.js');

const DEFAULT_AGENT = { name: 'claude', bin: 'claude', args: [], headlessArgs: [], promptMode: 'positional' };

/**
 * Open an interactive agent session.
 *
 * `terminalApp`:
 *   - 'iterm' | 'terminal'  → spawn a new macOS terminal tab via osascript
 *   - 'inline'              → run attached to the current TTY
 *   - 'headless'            → detached child, stdout/stderr to state/logs/<id>-<ts>.log.
 *                             The profile's `headlessArgs` are appended (e.g. `-p`), so
 *                             the agent runs to completion with nobody at the keyboard.
 *
 * `agent` is a profile from config (`{ name, bin, args, promptMode, promptFlag? }`).
 * `claudeBin` is a deprecated shim — used if `agent` is missing.
 *
 * Auto-cleanup: on child exit (clean, Ctrl-C, or tab close), `issue-miner on-exit <id>`
 * runs once to clear the lockfile and fire any configured lifecycle hooks. `run` is the
 * launch's token (lifecycle `session.run`), passed back as `--run` so a stale session's
 * exit can be told apart from the current one.
 */
export function spawnAgentSession({
  cwd,
  prompt,
  terminalApp = 'iterm',
  agent,
  claudeBin,
  identifier = null,
  run = null,
}) {
  const profile = resolveProfile({ agent, claudeBin });

  if (terminalApp === 'headless') {
    return runHeadless({ cwd, prompt, profile, identifier, run });
  }
  if (terminalApp === 'inline') {
    runInline({ cwd, prompt, profile, identifier, run });
    return { terminalApp: 'inline', agent: profile.name };
  }

  if (process.platform !== 'darwin') {
    console.error('[spawner] Non-darwin platform — falling back to inline.');
    runInline({ cwd, prompt, profile, identifier, run });
    return { terminalApp: 'inline', agent: profile.name };
  }

  const shellCmd = buildShellCommand({ cwd, prompt, profile, identifier, run });
  const script = terminalApp === 'terminal' ? appleTerminalScript(shellCmd) : iTermScript(shellCmd);

  const res = spawnSync('osascript', ['-e', script], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`osascript failed: ${(res.stderr || '').trim() || 'status ' + res.status}`);
  }
  return { ...parseSpawnOutput(res.stdout, terminalApp), agent: profile.name };
}

// Back-compat export so older callsites keep working.
export const spawnClaudeSession = spawnAgentSession;

function resolveProfile({ agent, claudeBin }) {
  let profile = DEFAULT_AGENT;
  if (agent && agent.bin) profile = { ...DEFAULT_AGENT, ...agent };
  else if (claudeBin) profile = { ...DEFAULT_AGENT, bin: claudeBin };
  return {
    ...profile,
    args: (profile.args ?? []).map(expandTokens),
    headlessArgs: (profile.headlessArgs ?? []).map(expandTokens),
  };
}

function parseSpawnOutput(stdout, terminalApp) {
  const line = (stdout || '').trim();
  if (!line) return { terminalApp };
  const [sessionId, windowId, tabIndex] = line.split('|');
  return {
    terminalApp,
    sessionId: sessionId || null,
    windowId: windowId || null,
    tabIndex: tabIndex ? Number(tabIndex) : null,
  };
}

/**
 * Bring an iTerm session/tab to the foreground using ids captured at spawn time.
 * Returns { ok, reason } so callers can show why a focus call failed.
 */
export function focusSession({ sessionId, windowId, terminalApp }) {
  if (process.platform !== 'darwin') return { ok: false, reason: 'non-darwin' };
  if (terminalApp === 'headless') return { ok: false, reason: 'headless has no TTY' };
  if (terminalApp && terminalApp !== 'iterm') return { ok: false, reason: `focus unsupported for ${terminalApp}` };
  if (!sessionId) return { ok: false, reason: 'no sessionId stored' };

  const script = `
tell application "iTerm"
  activate
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if (id of s as string) is "${sessionId}" then
          tell s to select
          return "ok"
        end if
      end repeat
    end repeat
  end repeat
end tell
return "miss"
`;
  const res = spawnSync('osascript', ['-e', script], { encoding: 'utf8' });
  if (res.status !== 0) return { ok: false, reason: (res.stderr || '').trim() || `status ${res.status}` };
  const out = (res.stdout || '').trim();
  return out === 'ok' ? { ok: true } : { ok: false, reason: 'session not found (tab closed?)' };
}

function runInline({ cwd, prompt, profile, identifier, run }) {
  const { bin, args, useStdin } = buildAgentInvocation(profile, prompt);
  const child = spawn(bin, args, {
    cwd,
    stdio: [useStdin ? 'pipe' : 'inherit', 'inherit', 'inherit'],
  });
  if (useStdin) {
    child.stdin.write(prompt);
    child.stdin.end();
  }
  child.on('exit', (code) => {
    fireOnExit(identifier, code, run);
    process.exit(code ?? 0);
  });
}

function runHeadless({ cwd, prompt, profile, identifier, run }) {
  const logsDir = resolve(STATE_DIR, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = resolve(logsDir, `${identifier ?? 'session'}-${stamp}.log`);

  const headlessProfile = { ...profile, args: [...(profile.args ?? []), ...(profile.headlessArgs ?? [])] };
  const { bin, args, useStdin } = buildAgentInvocation(headlessProfile, prompt);

  // Detached bash wrapper: the agent and the follow-up `on-exit` run outside
  // this process, so the caller (watch loop or a short-lived on-exit) never
  // blocks on — or keeps alive — a stage that may take an hour.
  const script = [
    'log="$1"; agent_bin="$2"; id="$3"; run="$4"; shift 4',
    useStdin
      ? 'printf %s "$ISSUE_MINER_PROMPT" | "$@" >>"$log" 2>&1'
      : '"$@" >>"$log" 2>&1',
    'rc=$?',
    '[ -n "$id" ] && node "$agent_bin" on-exit "$id" --rc "$rc" ${run:+--run "$run"} >>"$log" 2>&1',
    'exit "$rc"',
  ].join('\n');
  const pid = spawnDetached(script, [logPath, AGENT_BIN, identifier ?? '', run ?? '', bin, ...args], {
    cwd,
    // ISSUE_MINER_BIN: the agent-settings.json hooks call back into issue-miner (guard-generated).
    env: { ...process.env, ISSUE_MINER_BIN: AGENT_BIN, ...(useStdin ? { ISSUE_MINER_PROMPT: prompt } : {}) },
  });

  return {
    terminalApp: 'headless',
    agent: profile.name,
    pid,
    logPath,
  };
}

/**
 * Run a bash script fully detached from the current process. Positional args
 * reach the script as $1..$n, so nothing is ever interpolated into shell code.
 */
export function spawnDetached(script, args, { cwd, env = process.env } = {}) {
  const child = spawn('bash', ['-c', script, 'bash', ...args], {
    cwd,
    env,
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  return child.pid;
}

/** `${PKG_ROOT}` in agent args → this package dir (e.g. for `--settings`). */
function expandTokens(arg) {
  return String(arg).replaceAll('${PKG_ROOT}', PKG_ROOT);
}

function fireOnExit(identifier, code, run = null) {
  if (!identifier) return;
  spawnSync('node', [AGENT_BIN, 'on-exit', identifier, '--rc', String(code ?? 0), ...(run ? ['--run', run] : [])], {
    stdio: 'inherit',
  });
}

function buildAgentInvocation(profile, prompt) {
  const bin = profile.bin;
  const args = [...(profile.args ?? [])];
  const mode = profile.promptMode ?? 'positional';

  if (mode === 'positional') {
    args.push(prompt);
    return { bin, args, useStdin: false };
  }
  if (mode === 'flag') {
    args.push(profile.promptFlag ?? '--message', prompt);
    return { bin, args, useStdin: false };
  }
  if (mode === 'stdin') {
    return { bin, args, useStdin: true };
  }
  throw new Error(`Unknown promptMode: ${mode} (agent ${profile.name})`);
}

function buildShellCommand({ cwd, prompt, profile, identifier, run }) {
  const cwdArg = shellEscape(cwd);
  const agentCmd = buildAgentShellCommand(profile, prompt);

  if (!identifier) {
    return `cd ${cwdArg} && ${agentCmd}`;
  }

  const logFile = resolve(STATE_DIR, `on-exit-${identifier}.log`);
  // Idempotency guard: fire on-exit once regardless of exit path.
  //   Agent returns cleanly  → explicit `__do_on_exit` call after the pipeline
  //   Tab closed / Ctrl-C    → trap fires `__do_on_exit`
  // Pass exit code into on-exit so we can refuse to auto-advance on crash.
  const onExitCmd = (rcVar) =>
    `node ${AGENT_BIN} on-exit ${identifier} --rc ${rcVar}${run ? ` --run ${shellEscape(run)}` : ''} >> ${shellEscape(logFile)} 2>&1`;
  const guard =
    `__on_exit_fired=false; ` +
    `__do_on_exit() { local rc=$1; if [ "$__on_exit_fired" != "true" ]; then __on_exit_fired=true; ${onExitCmd('"$rc"')}; fi; }; ` +
    `trap '__do_on_exit $?' EXIT INT TERM HUP; `;

  return `${guard}cd ${cwdArg} && ${agentCmd}; __do_on_exit $?; exit`;
}

function buildAgentShellCommand(profile, prompt) {
  const bin = profile.bin;
  const flatArgs = (profile.args ?? []).map(shellEscape).join(' ');
  const promptArg = shellEscape(prompt);
  const mode = profile.promptMode ?? 'positional';

  if (mode === 'positional') return [bin, flatArgs, promptArg].filter(Boolean).join(' ');
  if (mode === 'flag') {
    const flag = shellEscape(profile.promptFlag ?? '--message');
    return [bin, flatArgs, flag, promptArg].filter(Boolean).join(' ');
  }
  if (mode === 'stdin') return `printf %s ${promptArg} | ${bin} ${flatArgs}`.trim();
  throw new Error(`Unknown promptMode: ${mode} (agent ${profile.name})`);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function iTermScript(shellCmd) {
  const esc = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  // Mirror the original (known-good) shape — write text against the window's
  // current session after create — and only append id capture at the very end.
  return `
tell application "iTerm"
  activate
  if (count of windows) = 0 then
    create window with default profile
  else
    tell current window to create tab with default profile
  end if
  tell current session of current window
    write text "${esc}"
  end tell
  set theSession to current session of current window
  set theWindow to current window
  set theTab to current tab of theWindow
  return (id of theSession as string) & "|" & (id of theWindow as string) & "|" & (index of theTab as string)
end tell
`;
}

function appleTerminalScript(shellCmd) {
  const esc = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `
tell application "Terminal"
  activate
  set theTab to do script "${esc}"
  return ("" & (id of theTab as string)) & "|" & (id of window 1 as string) & "|0"
end tell
`;
}
