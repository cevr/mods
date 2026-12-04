// testbeds/reaper/start.ts: importing it connects this process to the ONE shared reaper (testbeds/reaper/run.ts)
// for this test run (keyed by a socket and lock in the run's temp dir, or REAPER_DIR when isolated from a TMPDIR
// leak detector). The first process to need the reaper starts it under a blocking exclusive flock held only across
// synchronous spawn+readiness (never across async I/O, so isolated realms sharing one JS thread never deadlock);
// kernel wake on lock release lets waiting processes connect directly. Each owner keeps an unref'd Unix socket
// connection to the reaper so a plain bun script is never held open by it, and the kernel closes the socket
// immediately when the owner exits or is killed with SIGKILL — waking the reaper on EOF with zero polling.
//
// tests/owned.ts, tests/service.ts and tests/plugin-start.test.ts import it and register spawned child PIDs via
// trackReaperChild / registerReaperChild so background services and detached TUIs are reaped when the test dies.
import * as BunServices from "@effect/platform-bun/BunServices"
import { connect, type Socket } from "bun"
import { Cause, Config, Console, Deferred, Effect, FileSystem, Match, Option, Path, Schema } from "effect"
import { acquireBlockingScratchLock, currentPid, detachedCheckoutBun, tryAcquireScratchLock } from "../../tests/scratch-child.ts"

const encodeHello = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ op: Schema.Literal("hello"), pid: Schema.Int, seen: Schema.optional(Schema.String) })),
)

const encodePid = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ op: Schema.Literals(["register", "unregister"]), pid: Schema.Int })),
)

interface ClientBuffer {
  buffer: string
}

interface ReaperConnection {
  readonly send: (line: string, waitAck: boolean) => Effect.Effect<void>
  readonly sendSync: (line: string) => void
}

interface PendingOp {
  readonly op: "register" | "unregister"
  readonly pid: number
}

interface ConnectState {
  settled: boolean
  closed: boolean
  socket: Option.Option<Socket<ClientBuffer>>
  buffer: string
}

interface ClientState {
  current: Option.Option<ReaperConnection>
  reported: boolean
}

type LaunchedProc = ReturnType<typeof detachedCheckoutBun>["proc"]

type ProbeOutcome =
  | { readonly ok: true; readonly spawned: Option.Option<LaunchedProc> }
  | { readonly ok: false; readonly error: string }

const singleLine = (cause: string) => cause.replace(/\s+/g, " ").trim()

const messageOf = (cause: unknown): string =>
  Match.value(cause).pipe(
    Match.when((value): value is Error => value instanceof Error, (error) => error.message),
    Match.orElse((other) => String(other)),
  )

const connectAndHello = (sockPath: string, pid: number, seen: Option.Option<string>): Effect.Effect<Option.Option<ReaperConnection>> =>
  Effect.callback<Option.Option<ReaperConnection>>((resume) => {
    const acks: Array<() => void> = []
    const state: ConnectState = {
      settled: false,
      closed: false,
      socket: Option.none(),
      buffer: "",
    }
    const settle = (value: Option.Option<ReaperConnection>) => {
      if (state.settled) return
      state.settled = true
      resume(Effect.succeed(value))
    }
    const drop = () => {
      state.closed = true
      while (acks.length > 0) {
        const next = acks.shift()
        if (next) next()
      }
      settle(Option.none())
    }
    const sendSync = (line: string) => {
      if (state.closed || Option.isNone(state.socket)) return
      state.socket.value.write(line)
    }
    const send = (line: string, waitAck: boolean): Effect.Effect<void> =>
      Effect.callback<void>((done) => {
        if (state.closed || Option.isNone(state.socket)) return done(Effect.void)
        if (waitAck) acks.push(() => done(Effect.void))
        const written = state.socket.value.write(line)
        if (written < 0) {
          if (waitAck) acks.pop()
          return done(Effect.void)
        }
        if (!waitAck) done(Effect.void)
      })
    const onLine = (socket: Socket<ClientBuffer>, line: string) => {
      if (line !== "ok") return
      if (!state.settled) {
        socket.unref()
        settle(Option.some({ send, sendSync }))
        return
      }
      const next = acks.shift()
      if (next) next()
    }
    const opening = Effect.tryPromise(() =>
      connect<ClientBuffer>({
        unix: sockPath,
        socket: {
          open: (socket) => {
            socket.data = { buffer: "" }
            state.socket = Option.some(socket)
            socket.write(`${encodeHello({ op: "hello", pid, seen: Option.getOrUndefined(seen) })}\n`)
          },
          data: (socket, chunk) => {
            state.buffer += chunk.toString("utf8")
            for (let nl = state.buffer.indexOf("\n"); nl !== -1; nl = state.buffer.indexOf("\n")) {
              const line = state.buffer.slice(0, nl)
              state.buffer = state.buffer.slice(nl + 1)
              onLine(socket, line)
            }
          },
          close: drop,
          error: drop,
          connectError: drop,
        },
      }),
    ).pipe(Effect.catch(() => Effect.sync(drop)))
    Effect.runFork(opening)
  })

const probeOrSpawnSync = (sockPath: string, livePath: string, seen: Option.Option<string>): ProbeOutcome => {
  const live = tryAcquireScratchLock(livePath)
  if (Option.isNone(live)) return { ok: true, spawned: Option.none() }
  live.value()
  const seenVars = Option.toArray(seen).map((file) => ["REAPER_SEEN", file] as const)
  const { proc, readReadySync } = detachedCheckoutBun("testbeds/reaper/run.ts", "REAPER_OWNER", [
    ["REAPER_SOCKET", sockPath],
    ["REAPER_LIVE", livePath],
    ...seenVars,
  ])
  const ready = readReadySync()
  if (!ready.ok) {
    proc.stdin.end()
    proc.unref()
    return { ok: false, error: ready.error }
  }
  return { ok: true, spawned: Option.some(proc) }
}

const attemptUnderLock = (sockPath: string, lockPath: string, livePath: string, pid: number, seen: Option.Option<string>) =>
  Effect.gen(function* () {
    const outcome = yield* Effect.acquireUseRelease(
      Effect.try({ try: () => acquireBlockingScratchLock(lockPath), catch: messageOf }),
      () => Effect.try({ try: () => probeOrSpawnSync(sockPath, livePath, seen), catch: messageOf }),
      (unlock) => Effect.sync(unlock),
    )
    if (!outcome.ok) return yield* Effect.fail(outcome.error)
    const conn = yield* connectAndHello(sockPath, pid, seen).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (Option.isSome(outcome.spawned)) {
            outcome.spawned.value.stdin.end()
            outcome.spawned.value.unref()
          }
        }),
      ),
    )
    if (Option.isSome(conn)) return conn
    if (Option.isSome(outcome.spawned)) return yield* Effect.fail("reaper closed connection before hello completed")
    return Option.none<ReaperConnection>()
  })

const ensureConnected = (sockPath: string, lockPath: string, livePath: string, pid: number, seen: Option.Option<string>) =>
  Effect.gen(function* () {
    const fast = yield* connectAndHello(sockPath, pid, seen)
    if (Option.isSome(fast)) return fast
    for (;;) {
      const conn = yield* attemptUnderLock(sockPath, lockPath, livePath, pid, seen)
      if (Option.isSome(conn)) return conn
    }
  })

const makeClient = () => {
  const ready = Effect.runSync(Deferred.make<Option.Option<ReaperConnection>>())
  const pending: Array<PendingOp> = []
  const state: ClientState = { current: Option.none(), reported: false }

  const reportOnce = (cause: string) =>
    Effect.sync(() => {
      if (state.reported) return false
      state.reported = true
      return true
    }).pipe(
      Effect.flatMap((shouldPrint) =>
        Match.value(shouldPrint).pipe(
          Match.when(true, () => Console.error(`reaper: disabled: ${singleLine(cause)}`)),
          Match.when(false, () => Effect.void),
          Match.exhaustive,
        ),
      ),
    )

  const start = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const reaperDir = yield* Config.option(Config.String("REAPER_DIR"))
    const tmpDir = yield* Config.option(Config.String("TMPDIR"))
    const rawDir = Option.getOrElse(Option.orElse(reaperDir, () => tmpDir), () => "/tmp")
    yield* fs.makeDirectory(rawDir, { recursive: true })
    const runDir = yield* fs.realPath(rawDir)
    const sockPath = path.join(runDir, "r.sock")
    const lockPath = path.join(runDir, "r.lock")
    const livePath = path.join(runDir, "r.live")
    const seen = yield* Config.option(Config.String("REAPER_SEEN"))
    const conn = yield* ensureConnected(sockPath, lockPath, livePath, currentPid(), seen)
    state.current = conn
    if (Option.isSome(conn)) {
      for (const item of pending) conn.value.sendSync(`${encodePid(item)}\n`)
      pending.length = 0
    }
    yield* Deferred.succeed(ready, conn)
  }).pipe(
    Effect.catchCause((cause) => reportOnce(Cause.pretty(cause))),
    Effect.ensuring(Deferred.succeed(ready, Option.none())),
    Effect.provide(BunServices.layer),
    Effect.ignore,
  )

  const register = (pid: number): Effect.Effect<void> => {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === currentPid()) return Effect.void
    return Deferred.await(ready).pipe(
      Effect.flatMap((conn) =>
        Option.match(conn, {
          onNone: () => Effect.void,
          onSome: (active) => active.send(`${encodePid({ op: "register", pid })}\n`, true),
        }),
      ),
    )
  }

  const track = (pid: number): void => {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === currentPid()) return
    Option.match(state.current, {
      onSome: (conn) => conn.sendSync(`${encodePid({ op: "register", pid })}\n`),
      onNone: () => {
        pending.push({ op: "register", pid })
      },
    })
  }

  const untrack = (pid: number): void => {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === currentPid()) return
    Option.match(state.current, {
      onSome: (conn) => conn.sendSync(`${encodePid({ op: "unregister", pid })}\n`),
      onNone: () => {
        for (let i = pending.length - 1; i >= 0; i--) if (pending[i]?.pid === pid) pending.splice(i, 1)
      },
    })
  }

  return { start, register, track, untrack }
}

const client = makeClient()

/** Connects this test process to the run's shared reaper (starting it once under lock if absent). */
export const startReaper = client.start

/** Registers a child PID with the run's shared reaper and waits until the reaper acknowledges it. */
export const registerReaperChild = client.register

/** Registers a child PID with the run's shared reaper without blocking synchronous callers. */
export const trackReaperChild = client.track

/** Unregisters a child PID once its own lifecycle has cleanly stopped it and its descendants. */
export const untrackReaperChild = client.untrack

Effect.runFork(startReaper)
