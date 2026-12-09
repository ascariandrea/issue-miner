#!/usr/bin/env node

// Ink-based TUI for issue-miner.
// Separate entry from the CLI in bin/issue-miner.js — both are usable side-by-side.

import React from 'react';
import { render } from 'ink';
import htm from 'htm';
import { App } from '../tui/App.mjs';

const html = htm.bind(React.createElement);

// Alternate screen (like vim / less): the TUI owns the whole window and the
// shell's scrollback is restored on exit.
const altScreen = process.stdout.isTTY;
if (altScreen) process.stdout.write('\u001B[?1049h\u001B[H');
const leaveAltScreen = () => { if (altScreen) process.stdout.write('\u001B[?1049l'); };
process.on('exit', leaveAltScreen);

const { waitUntilExit } = render(html`<${App} />`);

const exit = () => process.exit(0);
process.on('SIGINT', exit);
process.on('SIGTERM', exit);

waitUntilExit().then(() => process.exit(0));
