// The host side of the worker protocol, written as a test driver: it starts a
// worker program the way the plugin does (worker/workers.ts `spawn`), speaks
// the real frames (../frame.ts) over the real pipes (../wire.ts), and keeps
// every event the boundary lets a host see, in order. The conformance suite
// (obligations.ts) drives any worker through it; nothing here knows the
// worker's language.
import { closeSync } from "node:fs"
import { Schema } from "effect"
import { Response, type Request } from "../frame.ts"
import { READY_MS } from "../limits.ts"
import { encodeFrame, makeFrameReader, makeOutputScanner, REQUEST_FD, RESPONSE_FD } from "../wire.ts"

/** One thing the host observed or did, in the order it happened. */
export type Event =
  | { readonly kind: "sent"; readonly frame: Request }
  | { readonly kind: "frame"; readonly frame: Response }
  | { readonly kind: "bad"; readonly text: string; readonly error: string }
  | { readonly kind: "output"; readonly text: string }
  | { readonly kind: "marker"; readonly token: string }
  | { readonly kind: "exit"; readonly code: number | null; readonly signal: string | null }

/** How to start a worker: the program and its arguments, run as the plugin runs it (a shell that points stderr at stdout). */
export interface Command {
  readonly argv: ReadonlyArray<string>
  /** Which column of the engine table (engines.ts) its cells come from. */
  readonly engine: string
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Response))

export interface Worker {
  readonly pid: number
  readonly events: ReadonlyArray<Event>
  /** The worker's frames so far. */
  readonly frames: () => ReadonlyArray<Response>
  /** The cell output so far (stdout and stderr, markers taken out). */
  readonly output: () => string
  readonly send: (frame: Request) => void
  /** The first frame not taken yet that `match` accepts, taken; rejects past `ms`, on a bad frame or when the worker exits. */
  readonly take: <F extends Response>(match: (frame: Response) => frame is F, ms?: number) => Promise<F>
  /** Resolves once the marker with `token` was read on stdout; rejects past `ms`. */
  readonly marker: (token: string, ms?: number) => Promise<void>
  /** Sets the token a marker must carry (the running cell's). */
  readonly expect: (token: string | undefined) => void
  /** The host closes its end of the request pipe, as it does when it lets the worker go. */
  readonly close: () => void
  readonly exited: Promise<number | null>
  /** Kills the worker's process group, as the host's kill does. */
  readonly kill: () => void
}

/** Starts `command` in `directory`, with frames on fd 3 (worker to host) and fd 4 (host to worker). */
export const start = (command: Command, directory: string): Worker => {
  const child = Bun.spawn(["/bin/sh", "-c", 'exec "$@" 2>&1', "opencode-kernel", ...command.argv], {
    cwd: directory,
    env: { ...process.env, BUN_OPTIONS: undefined, BUN_BE_BUN: "1" },
    stdio: ["ignore", "pipe", "ignore", "pipe", "pipe"],
    detached: true,
  })
  const responses = child.stdio[RESPONSE_FD]
  const requests = child.stdio[REQUEST_FD]
  if (typeof responses !== "number" || typeof requests !== "number") throw new Error("no protocol pipes")
  const writer = Bun.file(requests).writer()
  const events: Event[] = []
  const taken = new Set<number>()
  const markers = new Set<string>()
  let ended = false
  const wakers = new Set<() => void>()
  const wake = () => {
    for (const each of wakers) each()
  }
  const push = (event: Event) => {
    events.push(event)
    wake()
  }
  let token: string | undefined
  const exited = child.exited.then((code) => {
    ended = true
    push({ kind: "exit", code, signal: child.signalCode === null ? null : String(child.signalCode) })
    return code
  })
  void (async () => {
    const reader = makeFrameReader()
    for await (const chunk of Bun.file(responses).stream()) {
      const read = reader.push(chunk)
      for (const text of read.frames) {
        try {
          push({ kind: "frame", frame: decode(text) })
        } catch (error) {
          push({ kind: "bad", text, error: String(error) })
        }
      }
      if (read.error !== undefined) push({ kind: "bad", text: "", error: read.error })
    }
  })().catch(() => undefined)
  void (async () => {
    const scanner = makeOutputScanner(() => token)
    const decoder = new TextDecoder()
    for await (const chunk of child.stdout) {
      for (const segment of scanner.push(decoder.decode(chunk, { stream: true }))) {
        if (segment.text.length > 0) push({ kind: "output", text: segment.text })
        if (segment.marker !== undefined) {
          markers.add(segment.marker)
          push({ kind: "marker", token: segment.marker })
        }
      }
    }
  })().catch(() => undefined)

  /** Waits until `found` gives a value, the worker ends, or `ms` pass. */
  const until = <A>(found: () => A | undefined, what: string, ms: number): Promise<A> =>
    new Promise((resolve, reject) => {
      const check = () => {
        const bad = events.find((event) => event.kind === "bad")
        if (bad?.kind === "bad") return finish(() => reject(new Error(`bad frame while waiting for ${what}: ${bad.error}`)))
        const value = found()
        if (value !== undefined) return finish(() => resolve(value))
        if (ended) finish(() => reject(new Error(`the worker exited while waiting for ${what}`)))
      }
      const timer = setTimeout(() => finish(() => reject(new Error(`no ${what} within ${ms} ms`))), ms)
      const finish = (then: () => void) => {
        clearTimeout(timer)
        wakers.delete(check)
        then()
      }
      wakers.add(check)
      check()
    })

  return {
    pid: child.pid,
    events,
    frames: () => events.flatMap((event) => (event.kind === "frame" ? [event.frame] : [])),
    output: () => events.map((event) => (event.kind === "output" ? event.text : "")).join(""),
    send: (frame) => {
      const encoded = encodeFrame(frame)
      if (encoded._tag === "Oversized") throw new Error("oversized frame")
      events.push({ kind: "sent", frame })
      writer.write(encoded.bytes)
      void Promise.resolve(writer.flush()).catch(() => undefined)
    },
    take: <F extends Response>(match: (frame: Response) => frame is F, ms = READY_MS) =>
      until<F>(
        () => {
          for (const [index, event] of events.entries()) {
            if (taken.has(index) || event.kind !== "frame" || !match(event.frame)) continue
            taken.add(index)
            return event.frame
          }
          return undefined
        },
        "the awaited frame",
        ms,
      ),
    marker: (expected, ms = READY_MS) => until(() => (markers.has(expected) ? true : undefined), `marker ${expected}`, ms).then(() => undefined),
    expect: (next) => void (token = next),
    close: () => {
      try {
        void Promise.resolve(writer.end()).catch(() => undefined)
        closeSync(requests)
      } catch {}
    },
    exited,
    kill: () => {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    },
  }
}

export type Call = Extract<Response, { readonly type: "call" }>
export type Evaluated = Extract<Response, { readonly type: "evaluated" }>
/** What the host answers a call: a reply's body, or nothing (the call stays in flight). */
export type Answer = { readonly ok: true; readonly value: Schema.Json; readonly running?: string } | { readonly ok: false; readonly message: string } | undefined

export const isReady = (frame: Response): frame is Extract<Response, { type: "ready" }> => frame.type === "ready"
export const isCall = (frame: Response): frame is Call => frame.type === "call"
export const isType =
  <T extends Response["type"]>(type: T, id?: string) =>
  (frame: Response): frame is Extract<Response, { type: T }> =>
    frame.type === type && (id === undefined || ("id" in frame && frame.id === id))

/** A tool the cell may call, as the host lists it. */
export const listing = (id: string) => ({ id, description: `The ${id} tool.` })

let cells = 0

/** One cell from its evaluate to its result: each call it makes is answered by `answer`; the calls and the output come back too. */
export const runCell = async (
  worker: Worker,
  source: string,
  options: { readonly tools?: ReadonlyArray<string>; readonly answer?: (call: Call) => Answer; readonly id?: string; readonly token?: string; readonly ms?: number } = {},
) => {
  const id = options.id ?? `c${++cells}`
  const token = options.token ?? `t${id}`
  const ms = options.ms ?? READY_MS
  worker.expect(token)
  const from = worker.events.length
  worker.send({ type: "evaluate", id, token, source, tools: (options.tools ?? []).map(listing), withheld: [] })
  const calls: Call[] = []
  const answer = options.answer ?? (() => ({ ok: false, message: "no tools here" }))
  for (;;) {
    const frame = await worker.take((each): each is Call | Evaluated => isCall(each) || isType("evaluated", id)(each), ms)
    if (frame.type === "evaluated") {
      const output = () =>
        worker.events
          .slice(from)
          .map((event) => (event.kind === "output" ? event.text : ""))
          .join("")
      return { id, token, evaluated: frame, calls, output }
    }
    calls.push(frame)
    const reply = answer(frame)
    if (reply !== undefined) worker.send({ type: "reply", call: frame.call, ...reply } as Request)
  }
}
