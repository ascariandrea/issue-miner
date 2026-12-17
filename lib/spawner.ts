import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { STATE_DIR, PKG_ROOT, CLI_BIN } from './config.js';
import { getLifecycle } from './lifecycle.js';
import { launchFile } from './commands/paperclip.js';
import type { AgentProfile } from './config.js';

/** An agent profile resolved for a launch: its name and args with tokens expanded. */
export type Profile = AgentProfile & { name: string };

export type TerminalApp = 'iterm' | 'terminal' | 'inline' | 'headless';

/** What a launch returns: where the session runs, and how to find it again. */
export interface SpawnResult {
  /** iterm | terminal | inline | headless | paperclip | pass-through */
  terminalApp: string;
  agent?: string;
  pid?: number;
  logPath?: string;
  sessionId?: string | null;
  windowId?: string | null;
  tabIndex?: number | null;
}

interface Launch { cwd: string; prompt: string; profile: Profile; identifier: string | null; run: string | null }

const AGENT_BIN = CLI_BIN;

const DEFAULT_AGENT: Profile = { name: 'claude', bin: 'claude', args: [], headlessArgs: [], promptMode: 'positional' };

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
  reviewPrompt = null,
}: {
  cwd: string;
  prompt: string;
  terminalApp?: TerminalApp | string;
  agent?: Partial<Profile> | null;
  claudeBin?: string | null;
  identifier?: string | null;
  run?: string | null;
  reviewPrompt?: string | null;
}): SpawnResult {
  const profile = resolveProfile({ agent, claudeBin });

  // A Paperclip agent runs the stage in its own sandbox, whatever the terminal setting.
  if (profile.backend === 'paperclip') {
    return runPaperclip({ cwd, prompt, reviewPrompt, profile, identifier, run });
  }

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

export function resolveProfile({ agent, claudeBin }: { agent?: Partial<Profile> | null; claudeBin?: string | null }): Profile {
  // A Paperclip profile has no bin: it runs remotely (runPaperclip), keep it as it is.
  if (agent?.backend === 'paperclip') return agent as Profile;
  let profile = DEFAULT_AGENT;
  if (agent && agent.bin) profile = { ...DEFAULT_AGENT, ...agent };
  else if (claudeBin) profile = { ...DEFAULT_AGENT, bin: claudeBin };
  return {
    ...profile,
    args: (profile.args ?? []).map(expandTokens),
    headlessArgs: (profile.headlessArgs ?? []).map(expandTokens),
  };
}

function parseSpawnOutput(stdout: string, terminalApp: string): SpawnResult {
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
export function focusSession({ sessionId, terminalApp }: { sessionId?: string | null; windowId?: string | null; terminalApp?: string | null }): { ok: boolean; reason?: string } {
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

function runInline({ cwd, prompt, profile, identifier, run }: Launch): void {
  const { bin, args, useStdin } = buildAgentInvocation(profile, prompt);
  const child = spawn(bin, args, {
    cwd,
    stdio: [useStdin ? 'pipe' : 'inherit', 'inherit', 'inherit'],
  });
  if (useStdin) {
    child.stdin?.write(prompt);
    child.stdin?.end();
  }
  child.on('exit', (code) => {
    fireOnExit(identifier, code, run);
    process.exit(code ?? 0);
  });
}

function runHeadless({ cwd, prompt, profile, identifier, run }: Launch): SpawnResult {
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
 * Paperclip-backed stage: a detached `paperclip-stage` process creates the task, waits for it,
 * brings documents and the branch back, then `on-exit` runs with its exit code, exactly like a
 * headless session. Needs an issue and a run token (stage sessions always have both).
 */
function runPaperclip({ cwd, prompt, reviewPrompt = null, profile, identifier, run }: Launch & { reviewPrompt?: string | null }): SpawnResult {
  if (!identifier || !run) throw new Error(`agent profile "${profile.name}" (paperclip) runs issue stages only`);
  const logsDir = resolve(STATE_DIR, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = resolve(logsDir, `${identifier}-${stamp}.log`);
  const stage = getLifecycle(identifier)?.session?.stage ?? getLifecycle(identifier)?.state ?? 'stage';
  const file = launchFile(identifier, run);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ cwd, prompt, reviewPrompt, stage, profile }, null, 2));
  const script = [
    'log="$1"; agent_bin="$2"; id="$3"; run="$4"',
    'node "$agent_bin" paperclip-stage "$id" --run "$run" >>"$log" 2>&1',
    'rc=$?',
    'node "$agent_bin" on-exit "$id" --rc "$rc" --run "$run" >>"$log" 2>&1',
    'exit "$rc"',
  ].join('\n');
  const pid = spawnDetached(script, [logPath, AGENT_BIN, identifier, run], { cwd });
  return { terminalApp: 'paperclip', agent: profile.name, pid, logPath };
}

/**
 * A stage with nothing to run (e.g. a review Paperclip's loop already did): a detached
 * `on-exit` with rc 0, so the stage ends through the same path as a session.
 */
export function spawnPassThrough({ cwd, identifier, run, note }: { cwd: string; identifier: string; run: string; note: string }): SpawnResult {
  const logsDir = resolve(STATE_DIR, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = resolve(logsDir, `${identifier}-${stamp}.log`);
  const script = [
    'log="$1"; agent_bin="$2"; id="$3"; run="$4"; note="$5"',
    'printf "[issue-miner] %s\\n" "$note" >>"$log"',
    'node "$agent_bin" on-exit "$id" --rc 0 --run "$run" >>"$log" 2>&1',
  ].join('\n');
  const pid = spawnDetached(script, [logPath, AGENT_BIN, identifier, run, note], { cwd });
  return { terminalApp: 'pass-through', agent: 'none', pid, logPath };
}

/**
 * Run a bash script fully detached from the current process. Positional args
 * reach the script as $1..$n, so nothing is ever interpolated into shell code.
 */
export function spawnDetached(script: string, args: string[], { cwd, env = process.env }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): number | undefined {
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
function expandTokens(arg: unknown): string {
  return String(arg).replaceAll('${PKG_ROOT}', PKG_ROOT);
}

function fireOnExit(identifier: string | null, code: number | null, run: string | null = null): void {
  if (!identifier) return;
  spawnSync('node', [AGENT_BIN, 'on-exit', identifier, '--rc', String(code ?? 0), ...(run ? ['--run', run] : [])], {
    stdio: 'inherit',
  });
}

function buildAgentInvocation(profile: Profile, prompt: string): { bin: string; args: string[]; useStdin: boolean } {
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

function buildShellCommand({ cwd, prompt, profile, identifier, run }: Launch): string {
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
  const onExitCmd = (rcVar: string) =>
    `node ${AGENT_BIN} on-exit ${identifier} --rc ${rcVar}${run ? ` --run ${shellEscape(run)}` : ''} >> ${shellEscape(logFile)} 2>&1`;
  const guard =
    `__on_exit_fired=false; ` +
    `__do_on_exit() { local rc=$1; if [ "$__on_exit_fired" != "true" ]; then __on_exit_fired=true; ${onExitCmd('"$rc"')}; fi; }; ` +
    `trap '__do_on_exit $?' EXIT INT TERM HUP; `;

  return `${guard}cd ${cwdArg} && ${agentCmd}; __do_on_exit $?; exit`;
}

function buildAgentShellCommand(profile: Profile, prompt: string): string {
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

function shellEscape(value: unknown): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function iTermScript(shellCmd: string): string {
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

function appleTerminalScript(shellCmd: string): string {
  const esc = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `
tell application "Terminal"
  activate
  set theTab to do script "${esc}"
  return ("" & (id of theTab as string)) & "|" & (id of window 1 as string) & "|0"
end tell
`;
}
