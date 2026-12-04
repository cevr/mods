#!/usr/bin/env bun
// One host's Claude load, from its transcripts: the sessions active now, the
// weighted tokens of the last hour, and each agent kind's cost per active hour
// over the last 7 days. budget.ts runs this file on every host (remote hosts
// read it from stdin, so it imports nothing but node and bun) and prints one
// JSON line.
//
// Weighted tokens (W): input + 1.25 × cache-create(5m) + 2 × cache-create(1h)
// + 0.1 × cache-read + 5 × output, the Anthropic price ratios.
//
// The scan is incremental: ~/.cache/orchestrate/host-costs.json keeps each
// transcript's read offset and tallies, so a run reads only appended bytes. A
// run stops reading after --deadline-ms and the next run goes on from there.
//
// A session's project is its label (label.ts, set by `/pool project`), else
// its orchestrate run, else its repository. A subagent takes its session's.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const LOOKBACK = 7 * 24 * HOUR;
const ACTIVE = 10 * MINUTE;
const RECENT = 30 * MINUTE;
// A rate needs this much history: one turn of a new agent is not its hour.
const MIN_SPAN = 5 * MINUTE;

type Turn = [at: number, w: number];
type FileTally = {
  offset: number;
  cwd?: string;
  kind: string;
  sub: boolean;
  totalW: number;
  activeMs: number;
  lastAt: number;
  lastId?: string;
  lastW: number;
  turns: Turn[];
  // The last reply ended the turn: a subagent that has reported back.
  done?: boolean;
  // The first turn, when this run read the file from its start: the agent's age.
  firstAt?: number;
};
type Cache = { files: Record<string, FileTally> };

/** `session` is the root session's id: a subagent's owner, or the root itself. */
export type Session = { session: string; project: string; kind: string; sub: boolean; recentWph: number };
export type KindCost = { project: string; kind: string; agents: number; wph: number[] };
/**
 * One request in the agent queue (budget/queue.ts). `beat` is the waiter's last
 * sign of life; `granted` is when its turn came, and `started` when its agent did.
 */
export type Ticket = {
  id: string;
  session: string;
  project: string;
  kind: string;
  description: string;
  estimateWph: number;
  host: string;
  at: number;
  beat: number;
  granted?: number;
  started?: number;
};
export type HostLoad = { host: string; sessions: Session[]; w1h: number; kinds: KindCost[]; complete: boolean; queue: Ticket[] };

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const root = option('--projects') ?? join(homedir(), '.claude', 'projects');
const scanMs = Number(option('--deadline-ms') ?? 6000);
const cachePath = join(homedir(), '.cache', 'orchestrate', 'host-costs.json');

type Usage = Record<string, number | Record<string, number> | undefined>;

function weightOf(u: Usage): number {
  const n = (k: string): number => (typeof u[k] === 'number' ? (u[k] as number) : 0);
  const split = typeof u.cache_creation === 'object' ? u.cache_creation : undefined;
  const create =
    split !== undefined
      ? 1.25 * (split.ephemeral_5m_input_tokens ?? 0) + 2 * (split.ephemeral_1h_input_tokens ?? 0)
      : 1.25 * n('cache_creation_input_tokens');
  return n('input_tokens') + create + 0.1 * n('cache_read_input_tokens') + 5 * n('output_tokens');
}

const labelDir = join(homedir(), '.cache', 'orchestrate', 'labels');

/** The project of a session, by its id, working in `cwd`. */
export function projectFor(sessionId: string | undefined, cwd: string | undefined): string {
  if (sessionId) {
    try {
      return (JSON.parse(readFileSync(join(labelDir, `${sessionId}.json`), 'utf8')) as { project: string }).project;
    } catch {}
  }
  if (!cwd) return 'unknown';
  // A workspace sits at …/.work/<repo>/<name>; an adopted Rift copy at …/.rifts/<repo>/<name>.
  const m =
    cwd.match(/\/tmp\/orchestrate\/([^/]+)/) ??
    cwd.match(/\/(?:\.work|\.rifts)\/([^/]+)/) ??
    cwd.match(/\/Developer\/(?:personal|work)\/([^/.][^/]*)/) ??
    cwd.match(/\/workspaces\/([^/]+)/);
  return m?.[1] ?? basename(cwd);
}

// A root transcript is <session id>.jsonl; a subagent's sits in <session id>/subagents/.
const sessionOf = (file: string): string =>
  file.includes('/subagents/') ? basename(dirname(dirname(file))) : basename(file, '.jsonl');

const ROLES: [RegExp, string][] = [
  // A description that names the reviewer, the verifier's former name, is a verify.
  [/review|counsel|audit|verif|prove|probe|e2e|smoke/i, 'verify'],
  [/plan|design|spec/i, 'plan'],
  [/explore|search|find|survey|read|research/i, 'explore'],
  [/implement|build|fix|write|add|split|port|refactor|migrat/i, 'implement'],
];

// A role agent by its name, or its former one (`orchestrate-<role>`); the reviewer is the verifier's former name.
const ROLE_AGENT: Record<string, string> = { implementor: 'implement', reviewer: 'verify', verifier: 'verify' };
const roleAgent = (type: string) => /^(?:orchestrate-)?(implementor|reviewer|verifier)$/.exec(type)?.[1];

/**
 * An agent's kind: its type and the role its description names. A role agent
 * (`implementor`) is the worker in that role, so it keeps the cost history the
 * worker built in it. The status mod runs each of them as its own copy
 * (`status:worker`).
 */
export const kindFor = (agentType: string | undefined, description: string | undefined): string => {
  const named = agentType?.replace(/^status:/, '') || 'agent';
  const type = named === 'orchestrate-worker' ? 'worker' : named;
  const role = roleAgent(type);
  if (role) return `worker:${ROLE_AGENT[role]}`;
  return `${type}:${ROLES.find(([re]) => re.test(description ?? ''))?.[1] ?? 'task'}`;
};

/** A kind a cached tally holds under a former name, under its current one. */
export const currentKind = (kind: string): string => kind.replace(/^orchestrate-worker:/, 'worker:').replace(/:review$/, ':verify');

function kindOf(file: string): { kind: string; sub: boolean } {
  if (!file.includes('/subagents/')) return { kind: 'root', sub: false };
  let meta: { agentType?: string; description?: string } = {};
  try {
    meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
  } catch {}
  return { kind: kindFor(meta.agentType, meta.description), sub: true };
}

function transcripts(dir: string, since: number, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) transcripts(p, since, out);
    else if (e.name.endsWith('.jsonl') && statSync(p).mtimeMs >= since) out.push(p);
  }
  return out;
}

// Read the bytes appended since the last run, up to the last whole line.
function appended(file: string, offset: number): { text: string; offset: number } {
  const size = statSync(file).size;
  if (size < offset) offset = 0; // rewritten: the cull keeps lines, so a shorter file starts over
  if (size === offset) return { text: '', offset };
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return { text: '', offset };
    return { text: buf.subarray(0, end + 1).toString('utf8'), offset: offset + end + 1 };
  } finally {
    closeSync(fd);
  }
}

function tally(file: string, t: FileTally, now: number): void {
  const fromStart = t.offset === 0;
  const { text, offset } = appended(file, t.offset);
  if (offset < t.offset) Object.assign(t, { totalW: 0, activeMs: 0, lastAt: 0, lastId: undefined, lastW: 0, turns: [], done: undefined, firstAt: undefined });
  t.offset = offset;
  for (const line of text.split('\n')) {
    if (t.cwd === undefined && line.includes('"cwd"')) t.cwd = line.match(/"cwd":"([^"]+)"/)?.[1];
    // An agent its owner stopped writes no end_turn; the stop note marks it finished.
    if (line.includes('"type":"user"') && line.includes('[Request interrupted by user')) t.done = true;
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let d: { type?: string; timestamp?: string; message?: { id?: string; stop_reason?: string | null; usage?: Usage } };
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.type !== 'assistant' || !d.message?.usage) continue;
    const at = Date.parse(d.timestamp ?? '');
    if (!(at > 0)) continue;
    const w = weightOf(d.message.usage);
    t.done = d.message.stop_reason === 'end_turn';
    // One message spans several lines; the last line of a message id carries its final usage.
    if (d.message.id !== undefined && d.message.id === t.lastId) {
      t.totalW += w - t.lastW;
      const last = t.turns.at(-1);
      if (last) last[1] = w;
      t.lastW = w;
      continue;
    }
    if (t.lastAt > 0 && at - t.lastAt <= ACTIVE) t.activeMs += at - t.lastAt;
    t.totalW += w;
    t.lastAt = Math.max(t.lastAt, at);
    t.lastId = d.message.id;
    t.lastW = w;
    t.turns.push([at, w]);
    if (fromStart) t.firstAt ??= at;
  }
  t.turns = t.turns.filter(([at]) => at >= now - HOUR);
}

export const queuePath = join(homedir(), '.cache', 'orchestrate', 'queue.json');
/** This host's queue as written; budget/queue.ts drops the stale tickets. */
export function queueOf(): Ticket[] {
  try {
    return (JSON.parse(readFileSync(queuePath, 'utf8')) as { tickets?: Ticket[] }).tickets ?? [];
  } catch {
    return [];
  }
}

export function hostLoad(now = Date.now(), deadline = Date.now() + scanMs): HostLoad {
  let cache: Cache = { files: {} };
  try {
    cache = JSON.parse(readFileSync(cachePath, 'utf8'));
  } catch {}
  // A session copied under two project folders (a moved repo) counts once: the larger copy.
  const copies = new Map<string, { file: string; size: number }>();
  for (const file of transcripts(root, now - LOOKBACK)) {
    const key = file.slice(root.length).split('/').slice(2).join('/');
    const size = statSync(file).size;
    if ((copies.get(key)?.size ?? -1) < size) copies.set(key, { file, size });
  }
  const live = [...copies.values()].map((c) => c.file);
  const files: Record<string, FileTally> = {};
  let complete = true;
  // Newest first, so a run cut short by the deadline has the active sessions.
  const mtime = new Map(live.map((f) => [f, statSync(f).mtimeMs]));
  live.sort((a, b) => mtime.get(b)! - mtime.get(a)!);
  for (const file of live) {
    const kept = cache.files[file];
    const t = kept ? { ...kept, kind: currentKind(kept.kind) } : { offset: 0, ...kindOf(file), totalW: 0, activeMs: 0, lastAt: 0, lastW: 0, turns: [] };
    if (Date.now() < deadline) tally(file, t, now);
    else complete = false;
    files[file] = t;
  }
  mkdirSync(dirname(cachePath), { recursive: true });
  // Several waiters scan at once: a reader never sees half a file.
  const tmp = `${cachePath}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ files }));
  renameSync(tmp, cachePath);

  const sessions: Session[] = [];
  const kinds = new Map<string, KindCost>();
  let w1h = 0;
  for (const [file, t] of Object.entries(files)) {
    const project = projectFor(sessionOf(file), t.cwd);
    w1h += t.turns.reduce((n, [, w]) => n + w, 0);
    // A subagent that has reported back holds no slot, though it wrote within ACTIVE.
    if (t.lastAt >= now - ACTIVE && !(t.sub && t.done)) {
      const recent = t.turns.filter(([at]) => at >= now - RECENT);
      // A subagent younger than the window burns over its own age, not the whole window.
      const age = t.sub && t.firstAt !== undefined ? now - t.firstAt : RECENT;
      const span = Math.min(RECENT, Math.max(MIN_SPAN, age));
      const w = recent.reduce((n, [, x]) => n + x, 0);
      sessions.push({ session: sessionOf(file), project, kind: t.kind, sub: t.sub, recentWph: Math.round(w * (HOUR / span)) });
    }
    // An agent's cost per active hour, once it has run 5 minutes.
    if (t.sub && t.activeMs >= 5 * MINUTE) {
      const key = `${project}\0${t.kind}`;
      const k = kinds.get(key) ?? { project, kind: t.kind, agents: 0, wph: [] };
      k.agents++;
      k.wph.push(Math.round(t.totalW / (t.activeMs / HOUR)));
      kinds.set(key, k);
    }
  }
  return { host: hostname(), sessions, w1h: Math.round(w1h), kinds: [...kinds.values()], complete, queue: queueOf() };
}

if (import.meta.main && existsSync(root)) console.log(JSON.stringify(hostLoad()));
else if (import.meta.main) console.log(JSON.stringify({ host: hostname(), sessions: [], w1h: 0, kinds: [], complete: true, queue: queueOf() }));
