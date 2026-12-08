// Record and replay at the worker boundary (WORKER-CONTRACT.md, "Events"):
// the host side of a recorded session, fed to a fresh worker, each host frame
// sent once the worker frames that came before it in the recording are in.
// What differs between the two worker sides is named by its path.
import type { Request, Response } from "../frame.ts"
import { READY_MS } from "../limits.ts"
import { isReady, type Worker } from "./driver.ts"

/** One host frame and how many worker frames the host had read when it sent it. */
export interface Sent {
  readonly after: number
  readonly frame: Request
}

/** What a recorded worker said: its frames, and its stdout as text and markers in order. */
export interface Said {
  readonly frames: ReadonlyArray<Response>
  readonly stdout: ReadonlyArray<string>
}

/** The host frames of a session, each with its place among the worker's frames. */
export const hostSide = (worker: Worker): ReadonlyArray<Sent> => {
  const sent: Sent[] = []
  let read = 0
  for (const event of worker.events) {
    if (event.kind === "frame") read++
    if (event.kind === "sent") sent.push({ after: read, frame: event.frame })
  }
  return sent
}

/** The worker's frames, and its stdout with the text between two markers as one piece, however the pipe split it. */
export const workerSide = (worker: Worker): Said => {
  const stdout: string[] = []
  let text = ""
  for (const event of worker.events) {
    if (event.kind === "output") text += event.text
    if (event.kind !== "marker") continue
    if (text !== "") stdout.push(`out:${text}`)
    text = ""
    stdout.push(`marker:${event.token}`)
  }
  if (text !== "") stdout.push(`out:${text}`)
  return { frames: worker.frames(), stdout }
}

const until = async (ready: () => boolean, ms: number) => {
  for (let waited = 0; !ready(); waited += 10) {
    if (waited > ms) throw new Error("the replayed worker fell behind the recording")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Feeds `sent` to a fresh `worker`, then waits for as many frames as `expected` holds. */
export const replay = async (worker: Worker, sent: ReadonlyArray<Sent>, expected: Said) => {
  await worker.take(isReady)
  for (const each of sent) {
    await until(() => worker.frames().length >= each.after, READY_MS)
    if (each.frame.type === "evaluate") worker.expect(each.frame.token)
    worker.send(each.frame)
  }
  await until(() => worker.frames().length >= expected.frames.length, READY_MS)
  // The last marker may trail its frame on the other pipe.
  await until(() => workerSide(worker).stdout.length >= expected.stdout.length, 2_000).catch(() => undefined)
  return workerSide(worker)
}

/** The paths at which `a` and `b` differ (`frames.3.bindings.0.value`). */
export const differences = (a: unknown, b: unknown, path = ""): ReadonlyArray<string> => {
  if (Object.is(a, b)) return []
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return [path]
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...keys].flatMap((key) => differences((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], path === "" ? key : `${path}.${key}`))
}
