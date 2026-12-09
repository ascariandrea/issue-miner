/**
 * Clickable references for terminal output: OSC 8 hyperlinks (iTerm2,
 * Terminal.app 13+, WezTerm, kitty, VS Code…). When stdout is not a TTY
 * (launchd log, pipes) the URL is printed after the label instead.
 *
 *   ISSUE_MINER_HYPERLINKS=0 forces plain text, =1 forces links.
 */

function linksEnabled() {
  const flag = process.env.ISSUE_MINER_HYPERLINKS;
  if (flag === '0') return false;
  if (flag === '1') return true;
  return Boolean(process.stdout.isTTY);
}

export function hyperlink(text, url, { fallback = true } = {}) {
  if (!url) return text;
  if (linksEnabled()) return `\u001B]8;;${url}\u0007${text}\u001B]8;;\u0007`;
  return fallback ? `${text} <${url}>` : text;
}

const PR_URL = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;

/** "https://github.com/acme/web/pull/1234" → "web#1234" */
export function prRef(url) {
  const m = url?.match(PR_URL);
  return m ? `${m[2]}#${m[3]}` : url ?? '';
}

/** Clickable "web#1234" for a PR url, or '' when there is none. */
export function prLink(url, opts) {
  return url ? hyperlink(prRef(url), url, opts) : '';
}

/** Replace GitHub PR urls inside free text with clickable "repo#N" references. */
export function linkifyPrUrls(text) {
  if (!linksEnabled()) return text;
  return text.replace(new RegExp(PR_URL.source, 'g'), (url) => hyperlink(prRef(url), url));
}
