# The kernel worker contract

The kernel tool runs each session's cells in a worker process. Today that worker is a Bun program
(`worker/program.ts`); an engine switch will let OpenCode start another worker (a Luau engine) in its place,
Bun staying the default. This document is the boundary between the plugin (the host) and any worker: how the
host starts it, the frames both send, their order, and what a worker owes. The conformance suite in
`contract/` checks every obligation against a real worker process over the real pipes.

```sh
bun test mods/kernel/contract                                   # the Bun worker, and the mutants
KERNEL_WORKER='["/path/to/worker","--flag"]' KERNEL_WORKER_ENGINE=luau bun test mods/kernel/contract/conformance.test.ts mods/kernel/contract/replay.test.ts
```

A new engine adds a column to `contract/engines.ts` (the cells by purpose, and the texts it displays) and its
expected replay differences to `contract/replay.test.ts`; no test body names a language.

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

Each is checked by the test of the same id in `contract/conformance.test.ts` (`contract/obligations.ts`).

- **W1** Its first frame is `ready`, within `READY_MS` of the start.
- **W2** Every line it writes on fd 3 is one `Response`.
- **W3** It answers an `evaluate` with exactly one `evaluated` of the same id: the console output, then the last value.
- **W4** It ends a cell's stdout with the marker carrying the cell's token, after the cell's own output and before its result frame; writes outside the console go to stdout, not the display.
- **W5** A cell that throws is `evaluated` with `ok: false` and the error's text in its display, and the bindings made before the throw stay.
- **W6** `evaluated.bindings` names what the cell added, and the next cell sees it.
- **W7** A call of a listed tool is one `call` frame (name, input as given, `explicit` a boolean), and the reply's value resumes the cell.
- **W8** A reply with `ok: false` fails the call in the cell with the host's message; the cell can catch it.
- **W9** Calls a cell starts together are sent before any is answered, each with its own id, and never more than `MAX_PENDING_CALLS` unanswered.
- **W10** A tool the listing lacks fails in the cell and sends no `call`.
- **W11** Calls pending in the cell's last value are settled before the display.
- **W12** `attached` holds each attached file once, in order, absolute against the working directory.
- **W13** `snapshot` is answered with the data bindings, and names the live ones in `omitted` instead.
- **W14** A fresh worker `restore`s another worker's snapshot, names the bindings in `restored`, and the next cell reads their values.
- **W15** A reply with `running: <handle>` fails the awaiting cell with that handle, and the cell goes on.
- **W16** A `cut` during a cell is answered with `cutting`, then `cut` (snapshot included), in that order, with no `call` after `cutting`, and the marker is written.
- **W17** It exits 0 once the host closes the request pipe.
- **W18** It dies when its host dies, even while a cell computes (macOS has no parent-death signal: the worker watches for being reparented and kills its own group).

The suite's teeth (`contract/mutants.test.ts`): the Bun worker with its transport broken one way, each red on
the obligation it breaks: `no-ready` (W1, drops ready), `double-evaluated` (W3, sends the result twice),
`no-marker` (W4, drops the marker; W16 also fails), `cut-reordered` (W16, sends the cut's answer before
`cutting`). The mutants have no parent watcher, so W18 fails for each as well.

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

The suite's driver (`contract/driver.ts`) records exactly this list as `Event`s; the host does not record it.

What today's boundary gives toward the owner's goals, and what it lacks:

- **Non-blocking.** Gives: the host never waits on the worker beyond its clocks; calls run in the layer's scope, so a cut never waits for them (`workers.ts:405` `decide`, `:541` `cutCell`); a held call answers `running` and the cell goes on (W15). Lacks: one cell per session at a time (`model.ts:552`, `withPermits(1)`; a second request while a cell runs kills the worker, `program.ts:1050`); a worker computing without yielding cannot hear a cut, so the only stop is a kill that loses state (`workers.ts:541-568`); the worker reports nothing while it computes.
- **Observable.** Gives: every call and reply is a frame with an id; output streams on its own pipe. Lacks: no record of frames is kept (`workers.ts:602` `readFrames` decodes and drops; `call` frames live only in an in-memory `CallRecord`, `:442`); output is buffered per cell and read at its end (`workers.ts:627`), never surfaced while the cell runs; the session's own events are in memory only (`model.ts:239` `send` folds them into a `SynchronizedRef`).
- **Resumable.** Gives: a cut answers with the cell as it stood, its bindings and its `tools.map` ledger (`frame.ts` `MapRecord`), and the next cell reads it at `kernel.cut` to run what is left; calls in flight at a cut become handles (`workers.ts:501` `tally`). Lacks: a cell itself never resumes, only its data; closures and promises are dropped (`worker/codec.ts`); declarations are re-run from source on restore, side effects and all (`program.ts:837-851`).
- **Durable.** Gives: bindings are stored after every cell (`model.ts:617`) and after a cut (`:611`) in plugin storage (`opencode/snapshots.ts:35`); cell times survive a restart. Lacks: everything since the last snapshot dies with a kill (`workers.ts:276-278`); handles kept by a cut are an in-memory map (`model.ts:250` `kept`); no journal of frames to rebuild a session from.
- **Deterministic.** Gives: the worker's call ids are a counter (`program.ts:961`), the host's request ids too (`workers.ts:192`), and a fixed sequence of host frames yields the same worker frames (measured below). Lacks: the host's cell token is random (`workers.ts:750`, `crypto.randomUUID`) and handle ids derive from it (`:217`); a cell can read the clock, randomness, the environment and the file system; replies arrive in completion order, so the cell's interleaving follows the tools' timing; `explicit` depends on whether the cell awaited a call within one turn of the worker's loop (`program.ts:946`, `:966`); both clocks are wall time on the host.
- **Replayable.** Measured (`contract/replay.test.ts`): the host side of a fixed session (four cells, one tool call, one snapshot), sent to a fresh Bun worker with each host frame sent once the worker frames before it in the recording had arrived, gives the same worker frames and the same stdout (text between markers compared whole, since a pipe may split it), three runs out of three. What breaks it: cells that read time or randomness; replies whose order or timing differs from the recording (the order of later calls and of output follows them); a restore of declarations that re-runs side effects; `bun:jsc` clone bytes across Bun versions (snapshot values). Lacks: the host keeps no recording, so nothing can be replayed outside the suite.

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
