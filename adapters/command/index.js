import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QA_STATE_DIR, ensureDir, spawnQaProcess, validateBriefText } from '../../lib/qa.js';
import { buildJobQaBriefPrompt } from '../../lib/prompt.js';

/**
 * The default QA adapter: runs one shell command of yours per QA run.
 *
 *   "qa": { "enabled": true, "adapter": "command", "command": "./scripts/e2e.sh" }
 *
 * The command runs in the workspace root, detached, with:
 *   QA_ID          issue (or job) id            QA_PR_URL   the PR under test
 *   QA_ISSUE       Linear id, when known        QA_BRANCH   the PR head branch, when known
 *   QA_BRIEF_FILE  the brief written by the briefing session (Markdown text)
 *   QA_BUDGET_USD  qa.budgetUsd, for commands that drive an LLM agent
 *
 * It must print the QA run output protocol (see lib/qa.js), at least:
 *   exit=0  verdict=PASS  artifacts=/path/to/run/dir
 *   ----- REPORT -----
 *   - PASS 1. checkout with a coupon
 *   - FAIL 2. refund flow: 500 on /refunds
 * A run that ends without a verdict line is an ERROR.
 */
export default function commandAdapter(qa = {}) {
  return {
    name: 'command',
    supportsEnvs: false,

    planRun({ brief }) {
      if (!qa.command) return { kind: 'notRun', reason: 'qa.command is not set in config.json (adapter "command")' };
      return { kind: 'run', mode: 'command', label: 'qa.command', args: [], brief: brief.brief };
    },

    launchRun(identifier, { brief }, cfg, { issue = identifier, prUrl = null, branch = null } = {}) {
      ensureDir();
      const briefFile = resolve(QA_STATE_DIR, `${identifier}.run-brief.md`);
      writeFileSync(briefFile, brief);
      const env = {
        ...process.env,
        QA_ID: identifier,
        QA_ISSUE: issue ?? '',
        QA_PR_URL: prUrl ?? '',
        QA_BRANCH: branch ?? '',
        QA_BRIEF_FILE: briefFile,
        QA_BUDGET_USD: String(cfg.qa.budgetUsd),
      };
      return spawnQaProcess(identifier, qa.command, [], { env, shell: true });
    },

    // `issue-miner qa <pr> [--note "<what to test>"]`
    job: {
      usage: '[--note "<what to test>"]',
      parseOptions: (args, cfg, flag) => {
        if (!qa.command) throw new Error('qa.command is not set in config.json (adapter "command")');
        return { note: flag(args, '--note') };
      },
      briefPrompt: (pr, ctx) => buildJobQaBriefPrompt(pr, ctx),
      validateBrief: (raw) => {
        const b = validateBriefText(raw);
        return b.ok ? { ok: true, args: [], brief: b.brief } : b;
      },
    },
  };
}
