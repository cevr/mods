#!/usr/bin/env bun
// Label this Claude session with the project it works on, for the budget's
// per-project shares and costs: one checkout can hold several projects (a
// monorepo with several apps), so the session names its project, not its
// directory. The status mod's `/pool project <name>` runs this.
//
// Usage: bun label.ts --set <name>  fix the label
// Writes ~/.cache/orchestrate/labels/<session id>.json and prints the label.

import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

type Label = { project: string; source: 'set' };

const dir = join(homedir(), '.cache', 'orchestrate', 'labels');
const args = process.argv.slice(2);

function write(id: string, next: Label): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(next));
  return next.project;
}

const id = process.env.CLAUDE_CODE_SESSION_ID;
if (!id) process.exit(0);
const set = args.indexOf('--set');
const label = set >= 0 && args[set + 1] ? args.slice(set + 1).join(' ') : undefined;
if (label) console.log(write(id, { project: label, source: 'set' }));
