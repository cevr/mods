// The shared reaper testbeds/reaper/start.ts launches and connects to: ONE process per test run (per socket in
// the run's temp dir), woken by kernel EOF on an owner's Unix socket connection — never by polling ps on a timer.
//
// Each connected owner sends `hello`, registers child PIDs it spawns (`register`, looked up once in ps at
// registration time so PID reuse never kills an unrelated process), and may unregister them (`unregister`) after
// normal cleanup. When an owner's socket closes (normal exit, timeout, or SIGKILL), the reaper immediately freezes
// (SIGSTOP, plus any newly spawned descendants) and kills (SIGKILL) any surviving registered children of that
// owner. Once all connected owners have disconnected (or if the initial spawner died before anyone connected),
// the reaper removes its socket and exits.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { listen, type Socket, spawnSync, stdin, stdout, write } from "bun"
import { Cause, Config, Console, Deferred, Effect, FileSystem, Match, Option, Schema, Stream } from "effect"
import { descendants, parseTable, type Proc, signal, survivors, table } from "../../scripts/leaks.ts"
import { acquireBlockingScratchLock } from "../../tests/scratch-child.ts"

/** The reaper's own command line: never one of the processes it stops. */
const REAPER = /testbeds\/reaper\/run\.ts/

/** How many rounds the freeze takes at most: each finds the children of the last round's. */
const ROUNDS = 10

/**
 * Freezes `procs` (SIGSTOP) and, round by round, the children they had started since registration (a
 * `service restart` starting the new service as its owner died), until a round finds none: a frozen process
 * starts nothing more. The frozen set, to be stopped.
 */
const freeze = (procs: ReadonlyArray<Proc>): ReadonlyArray<Proc> => {
  const frozen = new Map(procs.map((proc) => [`${proc.pid} ${proc.started}`, proc]))
  for (let round = 0, fresh = [...procs]; round < ROUNDS && fresh.length > 0; round++) {
    signal(fresh, "SIGSTOP")
    const rows = table()
    fresh = [...frozen.values()].flatMap((proc) => descendants(rows, proc.pid)).filter((proc) => !frozen.has(`${proc.pid} ${proc.started}`) && !REAPER.test(proc.args))
    for (const proc of fresh) frozen.set(`${proc.pid} ${proc.started}`, proc)
  }
  return [...frozen.values()]
}

/** Single-PID lookup at registration time so PID-reuse checks work without scanning the full table on every child. */
const lookup = (pid: number): Option.Option<Proc> => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return Option.none()
  const out = spawnSync(["ps", "-p", String(pid), "-o", "pid=,ppid=,pgid=,lstart=,args="], { stdout: "pipe", stderr: "ignore" })
  const rows = parseTable(out.stdout.toString())
  const found = rows.find((row) => row.pid === pid && !REAPER.test(row.args))
  return Option.fromUndefinedOr(found)
}

const HelloMessage = Schema.Struct({
  op: Schema.Literal("hello"),
  pid: Schema.Int,
  seen: Schema.optional(Schema.String),
})

const PidMessage = Schema.Struct({
  op: Schema.Literals(["register", "unregister"]),
  pid: Schema.Int,
})

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([HelloMessage, PidMessage])))

interface Owner {
  readonly pid: number
  readonly seen: Option.Option<string>
  readonly procs: Map<string, Proc>
}

interface ConnData {
  buffer: string
}

const reapOwner = (owner: Owner) => {
  const rows = table()
  const registered = survivors([...owner.procs.values()], rows)
  const direct = descendants(rows, owner.pid).filter((proc) => !REAPER.test(proc.args))
  const alive = [...registered, ...direct]
  if (alive.length === 0) return
  // SIGKILL, frozen: a process given a SIGTERM may start another first (a TUI whose service ends starts a new one),
  // and the reaper is the last resort, after the test's own graceful cleanup could not run.
  signal(freeze(alive), "SIGKILL")
}

const program = Effect.gen(function* () {
  const socketPath = yield* Config.String("REAPER_SOCKET")
  const livePath = yield* Config.String("REAPER_LIVE")
  const defaultSeen = yield* Config.option(Config.String("REAPER_SEEN"))
  const fs = yield* FileSystem.FileSystem
  const unlockLive = yield* Effect.try({
    try: () => acquireBlockingScratchLock(livePath),
    catch: (cause) => String(cause),
  })
  yield* fs.remove(socketPath).pipe(Effect.ignore)
  const done = yield* Deferred.make<boolean>()
  const owners = new Map<Socket<ConnData>, Owner>()
  const state = { everConnected: false, stopping: false }

  const finish = () => {
    if (state.stopping) return
    state.stopping = true
    listener.stop(true)
    Effect.runFork(
      fs.remove(socketPath).pipe(
        Effect.ignore,
        Effect.andThen(Effect.sync(unlockLive)),
        Effect.andThen(Deferred.succeed(done, true)),
      ),
    )
  }

  const writeSeen = (owner: Owner, replySocket: Socket<ConnData>) => {
    const content = [...owner.procs.values()].map((proc) => `${proc.pid}\n`).join("")
    Option.match(owner.seen, {
      onNone: () => {
        replySocket.write("ok\n")
      },
      onSome: (file) => {
        Effect.runFork(
          fs.writeFileString(file, content).pipe(
            Effect.ignore,
            Effect.andThen(Effect.sync(() => {
              replySocket.write("ok\n")
            })),
          ),
        )
      },
    })
  }

  const handleLine = (socket: Socket<ConnData>, line: string) => {
    if (line === "") return
    const parsed = decodeMessage(line)
    if (Option.isNone(parsed)) return
    const msg = parsed.value
    Match.value(msg).pipe(
      Match.when({ op: "hello" }, (hello) => {
        state.everConnected = true
        const seen = Option.orElse(Option.fromUndefinedOr(hello.seen), () => defaultSeen)
        owners.set(socket, { pid: hello.pid, seen, procs: new Map() })
        socket.write("ok\n")
      }),
      Match.when({ op: "register" }, (reg) => {
        Option.match(Option.fromUndefinedOr(owners.get(socket)), {
          onNone: () => {
            socket.write("ok\n")
          },
          onSome: (owner) => {
            const found = lookup(reg.pid)
            if (Option.isSome(found)) owner.procs.set(`${found.value.pid} ${found.value.started}`, found.value)
            writeSeen(owner, socket)
          },
        })
      }),
      Match.when({ op: "unregister" }, (unreg) => {
        Option.match(Option.fromUndefinedOr(owners.get(socket)), {
          onNone: () => {
            socket.write("ok\n")
          },
          onSome: (owner) => {
            for (const [key, proc] of owner.procs) if (proc.pid === unreg.pid) owner.procs.delete(key)
            writeSeen(owner, socket)
          },
        })
      }),
      Match.exhaustive,
    )
  }

  const onDrop = (socket: Socket<ConnData>) => {
    const owner = Option.fromUndefinedOr(owners.get(socket))
    if (Option.isNone(owner)) return
    owners.delete(socket)
    reapOwner(owner.value)
    if (owners.size === 0 && state.everConnected) finish()
  }

  const listener = yield* Effect.try({
    try: () =>
      listen<ConnData>({
        unix: socketPath,
        socket: {
          open: (socket) => {
            socket.data = { buffer: "" }
          },
          data: (socket, chunk) => {
            socket.data.buffer += chunk.toString("utf8")
            for (let nl = socket.data.buffer.indexOf("\n"); nl !== -1; nl = socket.data.buffer.indexOf("\n")) {
              const line = socket.data.buffer.slice(0, nl)
              socket.data.buffer = socket.data.buffer.slice(nl + 1)
              handleLine(socket, line)
            }
          },
          close: onDrop,
          error: onDrop,
        },
      }),
    catch: (cause) => {
      unlockLive()
      return String(cause)
    },
  })

  // Watch stdin EOF only until at least one owner has connected, so if the initial spawner dies before
  // connecting, the reaper does not stay orphaned forever.
  yield* Stream.fromReadableStream({ evaluate: () => stdin.stream(), onError: (error) => error }).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.andThen(Effect.sync(() => {
      if (owners.size === 0 && !state.everConnected) finish()
    })),
    Effect.forkChild,
  )

  yield* Effect.promise(() => write(stdout, "ready\n"))
  yield* Deferred.await(done)
})

BunRuntime.runMain(
  program.pipe(
    Effect.provide(BunServices.layer),
    Effect.catchCause((cause) => Console.error(Cause.pretty(cause)).pipe(Effect.andThen(Effect.fail(cause)))),
  ),
)
