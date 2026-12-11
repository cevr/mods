# The kernel worker contract

The kernel tool runs each session's cells in a worker process. Today that worker is a Bun program
(`worker/program.ts`); an engine switch will let OpenCode start another worker (a Luau engine) in its place,
Bun staying the default. This document is the boundary between the plugin (the host) and any worker: how the
host starts it, the frames both send, their order, and what a worker owes. The conformance suite in
`contract/` checks every obligation against a real worker process over its real pipes.

The suite speaks to a worker through an abstract driver (`contract/adapter.ts`: start, evaluate, reply, cut,
snapshot, restore, close, and the events the host saw, in order). Two adapters implement it:

- `bun-frames` (`contract/bun-frames.ts`): today's boundary, `frame.ts` frames on fd 3 and 4, output on fd 1
  closed by the marker. Engine `bun` runs today's worker over it.
- `line-json` (`contract/line-json.ts`): the line-JSON protocol proposed for the Luau worker (below, "The
  line-JSON proposal"), on stdin and stdout. Engine `fake` runs a small fake worker over it
  (`contract/line-json-fake.ts`, cells written as JSON steps), so the protocol's obligations have a worker to
  pass before the Luau one exists.

```sh
bun test mods/kernel/contract                       # both engines, the mutants, and the import check
# Any worker, by command, in the column of the engine it stands for (here the Luau worker on line-json):
KERNEL_WORKER='["/path/to/worker","--flag"]' KERNEL_WORKER_ENGINE=fake bun test mods/kernel/contract/conformance.test.ts
```

A new engine adds a column to `contract/engines.ts`: its adapter, its command, its cells by purpose (with the
texts it displays) and its expected differences for W20 and W21. No check names a language. An obligation whose
protocol lacks what it needs (`Obligation.needs`, against the adapter's `capabilities`) passes as a test titled
"…: the protocol lacks X", which records the lack instead of running the check.

Sources: frames `frame.ts`; the pipes `wire.ts`; the host's side `worker/workers.ts` (behind the `Workers`
service, `service.ts`); the plugin's use of it `model.ts` (`run`); the Bun worker `worker/program.ts`; limits
`limits.ts`, `waiting.ts`; what the model is told `description.ts`.

## Protocol and Bun specifics

**Protocol** (any worker): the process start below, the descriptors, the frame format and every frame, the
output marker, the order of frames, one cell at a time, calls batched per turn of the worker's loop with at most
`MAX_PENDING_CALLS` unanswered, the cut handshake, snapshot and restore as opaque per-binding JSON, exit when
the request pipe ends, death with the host, `attached` as absolute paths.

**Bun/TypeScript specifics** (an engine does them its own way, or not at all): compiling a cell with
`Bun.Transpiler` in replMode and running it by indirect eval (`program.ts`, `makeEvaluator`); top-level
await; `console` capture into the display and `Bun.inspect` for values; the binding store's encoding
(`bun:jsc` structured clones, `worker/codec.ts`; imports and declarations kept as TypeScript source,
`worker/declarations.ts`); `tools` as a Proxy, the `CallPromise` that marks a call awaited or explicit;
the libraries built on the call frame (`tools.all`, `tools.map` and its ledger, call, shell and subagent
handles, `kernel.cut`, `kernel.bindings`, `tools.docs.search`); the parent watcher thread; the
`--config=/dev/null --no-env-file` flags and `BUN_BE_BUN`.

## Start

The host (`workers.ts` `spawn`) runs, per session, on the first cell or after the worker was lost:

```
/bin/sh -c 'exec "$@" 2>&1' opencode-kernel <runtime> --config=/dev/null --no-env-file <mods/kernel/worker/program.ts>
```

- `<runtime>` is the plugin's `runtime` option, else the host's own executable (a compiled OpenCode is Bun
  inside; `BUN_BE_BUN=1` makes it act as `bun`).
- cwd: the session's directory. env: the host's, without `BUN_OPTIONS`, with `BUN_BE_BUN=1`.
- Descriptors: 0 closed (`ignore`); 1 a pipe carrying stdout and stderr together (the shell points 2 at 1, so
  output arrives in write order); 3 a pipe for worker-to-host frames; 4 a pipe for host-to-worker frames.
- Its own process group (`detached`): every kill is `SIGKILL` to the group, so processes a cell started die
  with it.
- The worker has `READY_MS` (10 s) to send `ready`, else it is killed and the cell fails.
- Then, when the session has stored bindings, the host sends `restore` before the first `evaluate`.

## The wire

- A frame is one JSON value on one line, UTF-8, at most `MAX_FRAME_BYTES` (1 MiB). `snapshot`, `restore` and
  `cut` may be larger, up to `MAX_SNAPSHOT_FRAME_BYTES` (512 MiB): they travel as lines starting `+`, each a
  piece of the JSON, then one line with the last piece (`wire.ts` `encodeFrame`, `makeFrameReader`).
- A frame the host cannot decode as a `Response` (or a line past its limit, or bytes that are not UTF-8) kills
  the worker: "The kernel worker sent a bad frame".
- stdout carries the cell's own output (writes outside the engine's console). After a cell the worker writes
  the marker `\u001ekernel-end <token>\u001e` (`outputMarker`) with the token of the `evaluate`; only a marker
  with the running cell's token counts. Output no cell claims is kept as the worker's last words (diagnostics)
  for an error message if it dies.

## Frames

Host to worker (`Request`):

| type | fields | meaning |
|---|---|---|
| `evaluate` | `id`, `token`, `source`, `tools: {id, description, input?}[]`, `withheld: {id, reason}[]`, `cut?` | run one cell; `tools` is what it may call; `withheld` the tools it is refused, with why; `cut` the last cut's record (`kernel.cut`) |
| `reply` | `call`, `ok: true`, `value`, `running?` | a call's result; with `running` the call runs on past its hold as that handle |
| `reply` | `call`, `ok: false`, `message` | a call failed (refused, errored, over `MAX_REPLY_BYTES`) |
| `cut` | `id`, `reason: waiting\|idle\|started\|asking\|status`, `calls: {call, state: finished\|pending\|interrupted\|started, handle?}[]` | the host decided to end the running cell; where each call stood |
| `snapshot` | `id` | send the bindings for the store |
| `restore` | `id`, `bindings: {name, value}[]` | put stored bindings back |

Worker to host (`Response`):

| type | fields | meaning |
|---|---|---|
| `ready` | | started, serving requests |
| `call` | `call`, `name`, `input`, `explicit` | run tool `name` with `input`; `call` unique in the worker; `explicit` when the cell asked for the call's handle or did not await it in the turn it made it |
| `evaluated` | `id`, `ok`, `display`, `truncated`, `bindings: string[]`, `attached: string[]` | the cell ended: console output then the last value or the error; the names it added or rebound; the files it attached |
| `snapshot` | `id`, `bindings: {name, value}[]`, `omitted: {name, reason}[]` | the bindings, each value opaque JSON the worker alone reads back; each one left out with its reason (`function`, `live`, `unsupported`, `too-deep`, `too-large`, `instance of X`) |
| `restored` | `id`, `names: string[]` | the names the restore defined |
| `cutting` | `id` | the cut was heard; its answer follows |
| `cut` | `id`, `ok`, `display`, `truncated`, `bindings`, `attached`, `snapshot: {bindings, omitted}`, `maps: MapRecord[]`, `sleeps` | the cell as it stood, its bindings for the store, its `tools.map` runs in flight, how many timers it awaited |

## Sequences

**A cell.** `evaluate(id, token)` → zero or more `call` (each answered by one `reply`, in any order) →
stdout output → marker(token) → `evaluated(id)`. The worker writes the marker before the result frame; the
host ends the cell once it has both (they travel on two pipes). A cell whose last value holds pending calls
settles them before `evaluated`, and the worker waits for every call it sent to be answered before
`evaluated`, so the host never sees an orphaned call. Then the plugin sends `snapshot` and stores the answer
(`model.ts` `run`).

**Calls.** Calls made in one turn of the worker's loop are sent together after it (so siblings arrive as
siblings and `explicit` is known). At most `MAX_PENDING_CALLS` (32) are unanswered at once; the rest wait for
a reply. At most `MAX_CALLS_PER_CELL` (4096) per cell, refused in the worker. A tool not in `tools` never
reaches the host: the cell fails with the tool's withheld reason or the list of tools.

**The time bound** is the host's alone (`workers.ts`, header and `bounded`, `startWaiting`): a compute clock
(`timeoutMs`, 30 s) runs while no call is in flight and stops at the first `call` frame; a waiting clock
(`WAIT_MS`, 2 min) runs while one is. When one is spent the host decides a cut in one step: no reply reaches the
worker after it. It sends `cut`; the worker must answer `cutting` within `GRACE_MS` (1 s), then `cut` within
the compute limit; the host then kills it (retired) and stores `cut.snapshot`. A worker that does not answer in
time (it is computing and never yields) is killed, and every binding since the last snapshot is lost. An
automation's cell is never cut: its compute limit kills the worker.

**Restart.** Any end of the worker (idle timeout, abort, a kill, a crash, a plugin reload) loses only the
process: the next cell starts a new worker, sends `restore` with the stored bindings, and the plugin compares
`restored.names` with what was stored to tell the model what was lost (`model.ts` `lostOf`).

**Reset.** The host kills the worker and drops the stored bindings (`model.ts` `run`, `call.reset`); the
worker sees only the kill, and the next cell starts an empty one.

**Shutdown and crash.** The host kills the process group (`workers.ts` `kill`); it never closes the request
pipe to ask the worker to stop. A worker that exits on its own (code or signal) ends every wait with "The kernel
worker exited". A worker that receives `evaluate`, `snapshot` or `restore` while a cell runs may exit (the Bun
worker does); the host never sends one.

**Persistence.** Within a worker, top-level bindings are the engine's globals between cells. Across workers,
only what `snapshot` stored: `MAX_BINDING_BYTES` (16 MiB) per binding, `MAX_SNAPSHOT_BYTES` (256 MiB) in all,
by source for imports and declarations and by value for data (Bun; another engine chooses its own encoding, as
the values are its own).

## Obligations

Each is checked by the test of the same id in `contract/conformance.test.ts` (`contract/obligations.ts`), once per
engine. Where the two protocols differ, the obligation names each one's form.

- **W1** Its first frame is `ready`, within `READY_MS` of the start (bun-frames: `ready{}` on fd 3; line-json: `ready` answering `open`, seq 1).
- **W2** Every line it writes is one frame of its protocol (bun-frames: one `Response` on fd 3; line-json: one worker frame on stdout, `seq` from 1 with no gaps).
- **W3** It answers an `evaluate` with exactly one `evaluated` of the same id: the console output, then the last value.
- **W4** A cell's output is complete before its end, in write order (bun-frames: stdout ends with the marker carrying the cell's token, after the cell's own output and before `evaluated`, and writes outside the console go to stdout, not the display; line-json: `output` frames before `ended`).
- **W5** A cell that throws is `evaluated` with `ok: false` and the error's text in its display, and the bindings made before the throw stay.
- **W6** `evaluated.bindings` names what the cell added, and the next cell sees it.
- **W7** A call of a listed tool is one `call` frame (name, input as given, `explicit` a boolean), and the reply's value resumes the cell.
- **W8** A reply with `ok: false` fails the call in the cell with the host's message; the cell can catch it.
- **W9** Calls a cell starts together are sent before any is answered, each with its own id, and never more than `MAX_PENDING_CALLS` unanswered.
- **W10** A tool the listing lacks fails in the cell and sends no `call`.
- **W11** Calls pending in the cell's last value are settled before the display.
- **W12** (needs attach) `attached` holds each attached file once, in order, absolute against the working directory.
- **W13** (needs snapshot) A restart tells the agent every binding it can no longer use: `snapshot` names in `omitted` each binding it does not carry, and each it carries that would come back dead (throw or hang on use where the original answered); a store that carries everything alive names nothing (line-json: `snapshot` answered by `stored`, below). Asked with the `liveness` table (`contract/engines.ts`): each kind is made, snapshotted, used, restored into a fresh worker and used again; a carried binding whose use changes must be named, and a carried one that is named must indeed change. An engine without the table answers the `stored` cell's live binding by leaving it out and naming it.
- **W14** (needs snapshot) A fresh worker `restore`s another worker's snapshot, names the bindings in `restored`, and the next cell reads their values. The `stored` cell (`contract/engines.ts`) holds data of every kind the engine's store carries: on line-json, `FAKE_KEPT` for the fake, and for Luau `LUAU_KEPT` (every byte in a string, integers, a fraction, -0, NaN, the infinities, booleans, an array, number, boolean and string keys, nesting, a buffer, a vector, a table held twice, a cycle), read back by `LUAU_READ_KEPT`, which ends on `true`.
- **W15** (needs held) A reply with `running: <handle>` fails the awaiting cell with that handle, and the cell goes on.
- **W16** A cut during a cell is answered with the cell as it stood, and no call follows it (bun-frames: `cutting`, then `cut` with its snapshot, in that order, no `call` after `cutting`, and the marker is written; line-json: the worker's `cut` with its open calls).
- **W17** It exits 0 once the host lets it go (bun-frames: the host closes fd 4; line-json: `close`, or stdin ends).
- **W18** It dies when its host dies, even while a cell computes (macOS has no parent-death signal: the worker watches for being reparented and kills its own group).

The line-JSON note's obligations, numbered here and checked on both engines:

- **W19** (a) A host call leaves as a call frame and returns as a result; results arrive in any order (the suite
  answers last to first) and each settles its own call alone (line-json: one `settled` per call).
- **W20** (b) A fresh worker fed the same host frames in the same order writes the same worker frames, byte for
  byte, and the same output. The check records the transcripts of W3, W5, W6, W7, W9 and W19, replays each
  transcript's host lines into a fresh worker (each once the worker lines before it in the recording have
  arrived), and compares the paths that differ with the engine's expected list.
- **W21** (c) Nothing a cell observes comes from outside the frames: two workers given the same host frames read
  the same clock and random numbers. Checked the same way: the fields that differ against the engine's list.

What a cell has, on every engine:

- **W22** A cell decodes JSON text into a value and encodes a value as JSON text, with each object's keys in byte
  order and an integral number without a fraction (Bun: `JSON.parse`, `JSON.stringify`; Luau: the `json`
  global, `json.decode(text)` and `json.encode(value)`, which the cell cannot replace). The cell round-trips
  `contract/engines.ts` `JSON_TEXT` (an escape, a fraction, non-ASCII text, an empty object) and ends on the
  text: it must equal `JSON.stringify(JSON.parse(JSON_TEXT))`. On Luau, `null` decodes to nil (an absent
  member, a hole in an array), and `encode` refuses NaN, infinities, functions, mixed or non-string keys and
  cycles with an error naming what it refused.
- **W23** A cell that returns several values shows each, in order, separated by a tab as `print` separates them
  (line-json: `ended.values`, below). A JavaScript cell ends on one value, so `bun` has no such cell.
- **W24** A missing value and an empty string show differently: on line-json a returned nil shows as `nil` and an
  empty string as `""` (`line-json.ts` `shownEnd`, which the host and the suite both use). `bun` has no
  such cell: its display is Bun's own (a missing field, `undefined`, shows nothing).

On `bun`, W20 and W21 are expected-difference records, naming what differs: W20 `[]` (measured: each replay gave
the same frames and stdout), W21 `["display"]` (`Date.now` and `Math.random` are the process's own). On `fake`,
both lists are empty: the clock and seed come from `open`. A change in either direction turns the test red,
so the record moves only with the worker.

The suite's teeth (`contract/mutants.test.ts`): one proxy (`contract/mutants/proxy.ts <mutation>`) stands
between the suite and the real Bun worker, passing frames both ways and breaking one thing; each mutation is red
on the obligation it breaks: `no-ready` (W1, drops `ready`), `double-evaluated` (W3, sends `evaluated` twice),
`no-marker` (W4, drops the marker from stdout), `cut-reordered` (W16, sends the cut's answer before `cutting`).
On line-json, the fake run as `line-json-fake.ts no-ready` never answers `open` and is red on W1.

The suite stands alone: it loads with the packages the repository's workspaces declare (Bun's Effect services,
`contract/platform-test.ts`), with no OpenCode checkout linked. `contract/closure.test.ts` walks every file the
suite imports or spawns (the Bun worker included) and fails on a package no workspace declares.

## Engine capabilities the model is told about

What `description.ts` promises; an engine that lacks one needs its own description text.

1. The language and runtime: "Run TypeScript in a persistent kernel: one Bun process for this session"; the input is "TypeScript to run at the kernel's top level".
2. Persistence within a worker: top-level `let`, `const`, `var`, `function`, `class` stay defined for the next call.
3. Persistence across a restart: imports and function and class declarations (`const f = () => …` included) run again from their source, each at its latest version; data comes back by value, cycles included: primitives and BigInt, plain objects, arrays, Map, Set, Date, RegExp, Buffer, typed arrays, errors (type, name, message) and instances of those classes; closures made inside a function, instances of classes with #private members, promises and live objects do not; the result names each dropped binding and why.
4. Limits of the store: 16 MiB per binding, 256 MiB in all. `reset: true` starts empty.
5. The result: printed output (console.log and friends), then the last expression's value; promises in a returned array or object are awaited.
6. Top-level await.
7. `attach(...paths)` for PNG, JPEG, GIF, WebP, relative to the working directory; an image a tool returns reaches the code as a marker object.
8. `await tools.<id>(input)`, `tools.list()`, `tools.docs(name)`, `tools.docs.search(query)`; a failed call throws and can be caught.
9. Concurrency: calls started without awaiting run at the same time; `tools.all` and `tools.map(items, fn, { concurrency })` settle each as `{ ok, value | error }`; past 32 in flight a call waits its turn; a JavaScript `Promise.all` example.
10. Holds: a call still running after the hold throws `StillRunning` and runs on as its `.handle` (wait, refresh, stop); `tools.<id>(input).handle` is the handle at once.
11. Limits: the compute limit per call, paused while tool calls run; past it the kernel is killed and bindings since the last call are lost; the characters of output shown and the 64 KiB kept; calls in one session run one at a time.
12. In code-only mode, the tool catalog: each tool as `tools.<path>(input: <TypeScript-like type>)` (`tools.ts` `catalog`, `typeOf`, `pathOf`).

## Events

What the boundary lets the host observe, in order, for one cell (each from a frame, a pipe or the process):

1. worker started (spawn, pid) and `ready` (only for a new worker); `restore` sent and `restored` (restart)
2. cell started: `evaluate` sent (id, token, source, tools)
3. each tool call asked: `call` (call id, name, input, explicit)
4. each result given: `reply` sent (ok/value, ok/running handle, or failure message)
5. output: stdout chunks, in write order
6. output ended: the marker
7. value: `evaluated` (ok, display, bindings, attached)
8. stored: `snapshot` sent and answered
9. time bound hit: `cut` sent (reason, where each call stood), `cutting`, `cut` answered, then the retiring kill
10. ended otherwise: kill (reason: stopped, idle, aborted, compute spent, unheard cut, bad frame, plugin unloaded) and exit (code or signal)
11. reset: the kill and the store dropped (no frame)

The suite's driver (`contract/adapter.ts`) records this list as `Event`s, the same for both protocols (line-json adds `started`, `settled` and `yielded`); the host does not record it.

What today's boundary gives toward the owner's goals, and what it lacks:

- **Non-blocking.** Gives: the host never waits on the worker beyond its clocks; calls run in the layer's scope, so a cut never waits for them (`workers.ts:405` `decide`, `:541` `cutCell`); a held call answers `running` and the cell goes on (W15). Lacks: one cell per session at a time (`model.ts:552`, `withPermits(1)`; a second request while a cell runs kills the worker, `program.ts:1050`); a worker computing without yielding cannot hear a cut, so the only stop is a kill that loses state (`workers.ts:541-568`); the worker reports nothing while it computes.
- **Observable.** Gives: every call and reply is a frame with an id; output streams on its own pipe. Lacks: no record of frames is kept (`workers.ts:602` `readFrames` decodes and drops; `call` frames live only in an in-memory `CallRecord`, `:442`); output is buffered per cell and read at its end (`workers.ts:627`), never surfaced while the cell runs; the session's own events are in memory only (`model.ts:239` `send` folds them into a `SynchronizedRef`).
- **Resumable.** Gives: a cut answers with the cell as it stood, its bindings and its `tools.map` ledger (`frame.ts` `MapRecord`), and the next cell reads it at `kernel.cut` to run what is left; calls in flight at a cut become handles (`workers.ts:501` `tally`). Lacks: a cell itself never resumes, only its data; closures and promises are dropped (`worker/codec.ts`); declarations are re-run from source on restore, side effects and all (`program.ts:837-851`).
- **Durable.** Gives: bindings are stored after every cell (`model.ts:617`) and after a cut (`:611`) in plugin storage (`opencode/snapshots.ts:35`); cell times survive a restart. Lacks: everything since the last snapshot dies with a kill (`workers.ts:276-278`); handles kept by a cut are an in-memory map (`model.ts:250` `kept`); no journal of frames to rebuild a session from.
- **Deterministic.** Gives: the worker's call ids are a counter (`program.ts:961`), the host's request ids too (`workers.ts:192`), and a fixed sequence of host frames yields the same worker frames (measured below). Lacks: the host's cell token is random (`workers.ts:750`, `crypto.randomUUID`) and handle ids derive from it (`:217`); a cell can read the clock, randomness, the environment and the file system; replies arrive in completion order, so the cell's interleaving follows the tools' timing; `explicit` depends on whether the cell awaited a call within one turn of the worker's loop (`program.ts:946`, `:966`); both clocks are wall time on the host.
- **Replayable.** Measured (W20): the host side of six recorded sessions (the transcripts of W3, W5, W6, W7, W9 and W19: output, a failure, bindings, a tool call, a batch past `MAX_PENDING_CALLS`, results answered out of order), sent to a fresh Bun worker with each host frame sent once the worker frames before it in the recording had arrived, gives the same worker frames and the same stdout (compared whole, since a pipe may split it). What breaks it: cells that read time or randomness; replies whose order or timing differs from the recording (the order of later calls and of output follows them); a restore of declarations that re-runs side effects; `bun:jsc` clone bytes across Bun versions (snapshot values). Lacks: the host keeps no recording, so nothing can be replayed outside the suite.

## The line-JSON proposal

The worker protocol proposed for the Luau worker: one process per session, one JSON object a line on stdin
(host to worker) and stdout (worker to host), every worker frame with `seq` (one counter per session, from 1,
no gaps) and `cell`. Host frames: `open{session, limits}`, `eval{cell, code, tools[], limits}`,
`result{call, ok|error, value}`, `cut{cell, reason}`, `close`. Worker frames: `ready{session}` (added here, below), `started`, `output{text}`,
`call{call, name, args, mode: await|start}`, `settled{call}`, `yielded{open calls}`,
`ended{status, value, bindings, lost[]}`, `cut{open calls, partial maps}`, `error{kind, message}`. Restore is
a replay of the host's log, not a snapshot. `contract/line-json.ts` holds it as Schema; where the note leaves a
field open, it chooses (and says so in its header): `type` names a frame's kind, `open.clock` and `open.seed`
carry the host's clock and random seed, a failed `result` carries `error`.

### Frame by frame

| today | proposal | note |
|---|---|---|
| spawn + `ready{}` | `open{session, limits}` (host), answered by `ready{seq: 1, cell: "", session}` | added: the worker's first frame, so the host bounds the start (`READY_MS`, W1) |
| `evaluate{id, token, source, tools, withheld, cut?}` | `eval{cell, code, tools[], limits}` | token unneeded (output is a frame); withheld reasons and the last cut record have no field |
| — | `started` | new: cell started, observable |
| raw stdout + marker | `output{text}` | output becomes frames: no marker, ordered with calls by seq |
| `call{call, name, input, explicit}` | `call{call, name, args, mode: await\|start}` | explicit ≈ mode:start (today explicit also covers "not awaited in its tick") |
| `reply{ok:true, value}` / `reply{ok:false, message}` | `result{call, ok\|error, value}` | |
| `reply{..., running: handle}` | — | missing: a call still running past its hold answered with a handle |
| — | `settled{call}` | new: the cell consumed a result |
| — | `yielded{open calls}` | new: the worker is waiting only on calls (the host's compute clock pause point; today the host infers it from call frames) |
| `evaluated{ok, display, truncated, bindings, attached}` | `ended{status, value, bindings, lost[]}` | attached missing; truncated missing; display split into output frames + value |
| `cut{id, reason, calls[state, handle]}` (host) | `cut{cell, reason}` (host) | per-call states/handles at the cut missing |
| `cutting` + `cut{..., snapshot, maps, sleeps}` | `cut{open calls, partial maps}` (worker) | no "heard" ack (today's 1 s grace); no snapshot (replay replaces it) |
| `snapshot`/`snapshot` | `snapshot`/`stored{bindings, omitted}` | added, additive ("Additive fields and frames") |
| `restore`/`restored{names}` | `restore{bindings}`/`restored{names}` | added, additive |
| kill / fd-4 close | `close` | proposal adds a graceful end |
| worker exit / bad frame | `error{kind, message}` | proposal adds a typed fault frame |

### What today's boundary has that the proposal lacks (required additions)

These go back to the protocol's builders. The suite shows the first two: on `line-json`, W12 lacks `attach`,
W15 lacks `held`, and each is a "…: the protocol lacks X" test until the protocol
gains it.

1. attach / images: `evaluated.attached` (absolute paths, each once, in order; the host reads the files). Needs a field on `ended` (and on the worker `cut`) or an `attach{path}` frame.
2. Held calls: `reply.running = <handle>` (the call runs on as a handle; the cell gets StillRunning with it) and the cut's per-call `state` + `handle`, so calls kept by a cut become handles; handle library calls (`tools.handles.*`, shell and subagent handles) are ordinary tool calls on top.
3. Persistence kinds the model is promised (for data, the line-JSON `snapshot` and `restore` frames now carry it: "Additive fields and frames"; declarations and closures still do not survive a restart): top-level let/const/var/function/class kept across cells; across a restart declarations re-run, data by value (primitives, BigInt, objects, arrays, Map, Set, Date, RegExp, Buffer, typed arrays, errors, class instances), with `omitted{name, reason}` naming what is dropped; limits 16 MiB per binding, 256 MiB total. Replay must say how a restart past a log the host no longer holds (or a log over a limit) is handled, and what `lost[]` names.
4. Reset (`reset: true`): today a kill + dropped store; in replay terms: drop the log, new worker. Needs to be stated.
5. Withheld tools with reasons (`evaluate.withheld`): a refused tool's reason is told in the cell; the last cut's record (`evaluate.cut`, read as `kernel.cut`).
6. The cut's two-step answer (heard within 1 s, answer within the compute limit) so a host can tell "computing" from "answering". (Its other half, the start handshake, is added: see "The start handshake" below.)
7. Output bounds: `truncated`, display limit 64 KiB (head 48 KiB + tail); per-cell call limits (≤32 in flight, ≤4096 per cell); frame size limits.
8. Death with the host (the worker watches for reparenting; macOS has no parent-death signal) and process-group kill of anything a cell started.
9. Tool listing with docs: `tools[]` entries carry `description` and optional JSON Schema `input` (`tools.docs`, `tools.docs.search` in the cell).

### The start handshake (added)

The worker answers `open` with exactly one frame before any other:

```
{"type":"ready","seq":1,"cell":"","session":"<open.session>"}
```

- `seq` is 1: it is the session's first worker frame, so "seq without gaps" holds from it; the next frame is 2.
- `cell` is `""`: it belongs to the session, not to a cell (as `error` frames of the session do).
- `session` echoes `open.session`, so the host ties the answer to its `open`; nothing in it comes from outside
  the host's frames, so W20's replay stays byte for byte.
- The host bounds it by `READY_MS` (10 s) from the start, as W1 does for Bun's `ready`; a worker that does not
  answer in time is killed. A second `open` gets no `ready` (the fake answers it with an `error`).

### Additive fields and frames

Each is optional: a worker without it still works, and the host degrades to what it did before. The fake sends
each; `line-json-fake.ts old` is a worker from before them, the mutant of the host laws.

**`ended.values`** (W23): every value the cell returned, in order, nil as `null`, `[]` when it returned none.
`value` stays, the first value (`null` for none), for a host that reads it alone. The host reads `values` on
`status: "ok"` and shows the values separated by a tab, nil as `nil` and an empty string as `""` (W24); without
it, `value`, where `null` (nil or no value, which it cannot tell apart) shows nothing.

```
cell:  return 1, "two", { three = 3 }
       {"type":"ended","seq":4,"cell":"c1","status":"ok","value":1,"values":[1,"two",{"three":3}],"bindings":[],"lost":[]}
shows: 1<TAB>two<TAB>{"three":3}
```

**Snapshot and restore** (W13, W14): a worker that keeps its data globals across a restart says so in its
`ready` with `"snapshot":true`. Only then does the host send it, after each cell that ends and within the
grace of a cut before it retires the worker, a `snapshot` frame, and, to a fresh worker before its first cell, a
`restore` frame with what the last snapshot stored. Each is answered by one frame of the session (`cell: ""`),
within the compute limit (`open.limits.computeMs`, as Bun's snapshot and restore; a cut's snapshot within the
grace); a worker that does not answer in time is killed and its globals are lost.

```
host:   {"type":"snapshot"}
worker: {"type":"stored","seq":9,"cell":"","bindings":[{"name":"people","value":<the worker's JSON>}],"omitted":[{"name":"f","reason":"function"}]}
host:   {"type":"restore","bindings":[{"name":"people","value":<the same JSON, as it came>}]}
worker: {"type":"restored","seq":2,"cell":"","names":["people"]}
```

- `stored.bindings`: every global that holds data, each `value` in the worker's own JSON encoding, opaque to
  the host, which stores it as it came and hands it back unchanged. `stored.omitted`: every other global, with
  its reason from `frame.ts` `OmissionReason`. For Luau: a function `function`; a thread, a userdata or a call
  handle `live`; a table with a metatable `unsupported`; nesting past the worker's depth `too-deep`.
- The encoding must give back every Luau data kind exactly (`LUAU_KEPT`): strings as bytes (not only UTF-8),
  numbers with -0, NaN and the infinities, booleans, tables with their array part and keys of every data kind but
  a table, nesting, a table held twice as one table, cycles, buffers by their bytes, vectors. A cell's view
  across the restart is as if the worker had not stopped.
- The host bounds what it keeps as Bun does (`limits.ts`): a value whose JSON text is over `MAX_BINDING_BYTES`,
  or over what is left of `MAX_SNAPSHOT_BYTES` for all of them, is not stored and is named `too-large`.
- `restored.names`: the globals the restore defined; the host names each stored one missing from it lost in the
  first result after the restart (`model.ts` `lostOf`), as on Bun.
- A worker without `ready.snapshot` is never sent either frame: the host stores the names its cells bound and
  restores none, so the first result after a restart names each one lost.

### What the proposal has that today's boundary lacks

- `seq` on every worker frame, without gaps, and the cell id on every frame (W2 checks `seq` on line-json).
- `started`, and `output` as frames ordered with calls, so no marker and no token are needed (W4).
- `settled`: the host sees which result the cell consumed (W19).
- `yielded`: the worker says it waits only on calls, so the compute clock need not be inferred from call frames.
- `mode: start` on a call, close to today's `explicit`.
- A worker-side `cut` with the open calls and partial maps; a typed `error` frame; `close`, a graceful end
  (today's host never ends the worker gracefully: "What the engine switch needs", item 7).
- The clock, random numbers and ids from the host (`open`, `eval`), so a cell observes nothing outside the
  frames (W21, obligation (c)).
- Replay as the restore (W20, obligation (b)): the same host frames give the same worker frames byte for byte,
  so closures and live values survive a restart. Today's Bun worker already replays its own frames byte for
  byte in the suite's sessions (W20 on `bun`), but nothing keeps a cell from reading the clock, randomness, the
  environment or files, the host's cell token is random (`workers.ts:750`), and its restore is a snapshot.

## What the engine switch needs (not done here)

The plugin reaches the worker only through the `Workers` service (`service.ts:129`); `model.ts` holds no
worker internals. The places that assume the Bun worker or TypeScript:

1. `worker/workers.ts:650-675` (`spawn`): the argv is a Bun runtime (`config.runtime ?? process.execPath`, `--config=/dev/null`, `--no-env-file`) and the program `WORKER` (`workers.ts:40`, `program.ts`); `BUN_BE_BUN` in its env (`:670`). The command must become a choice.
2. `model.ts:570-571` with `opencode/snapshots.ts:35`: stored bindings carry no engine tag; their values are one engine's encoding (`worker/codec.ts:24` `bun:jsc`; declarations as TypeScript source, `program.ts:811-851`). A switch would restore Bun clones into another engine.
3. `description.ts:15` (the input is "TypeScript"), `:74` ("Run TypeScript … one Bun process"), `:76` (JavaScript binding and value kinds), `:78` (promises, top-level await), `:35-37` (`Promise.all` example), `:40` (`StillRunning`, `.handle`), `:56` (`attach`): the model's words are one engine's.
4. `tools.ts:150` (`typeOf`, JSON Schema as TypeScript-like types), `:207` (`pathOf`, JavaScript property paths), `:216` (`catalog`), `:201` (`docsOf`): the catalog the model reads is written in TypeScript syntax.
5. `worker/program.ts:48-54`: the worker imports host modules (`output.ts`, `tools.ts` `notHere`/`reasonFor` for the refusal words, `summary.ts` `searcher` for `tools.docs.search`, `wire.ts`); another engine must reproduce their behaviour from this document.
6. Libraries on top of the call frame live in the Bun worker and are promised to the model: `tools.all`/`tools.map` (`worker/fanout.ts`), call handles over `tools.handles.*` (`worker/call-handle.ts`), shell handles (`worker/shell-handle.ts`), subagent handles (`worker/subagent-handle.ts`), `kernel.cut`, `kernel.bindings` (`program.ts`); the host reads the JavaScript notions in a cut's answer (`maps`, `sleeps`, `workers.ts:569`).
7. `worker/workers.ts:156`: the host's `writer.end()` does not close the request pipe (measured: the Bun worker kept running; closing the descriptor made it exit 0, W17), and the host always kills the group (`:170`). An engine with state to flush on a graceful stop never gets one.
8. `worker/program.ts:1100` (`watchParent`): death with the host is the worker's own job (W18); each engine must implement it.
