// The kernel's INFO lines in the server log: one per cut, retire, worker start and compute-limit end, so a slow or
// lost cell can be read after the fact. Each carries the session id and counts only: never a cell's code, its
// output, a binding's name or a path.

/** A whole, non-negative count of ms or items, as a line shows it. */
const count = (value: number) => Math.round(Math.max(0, value) || 0)

/** `key=value` pairs, each count whole. */
const counts = (pairs: Record<string, number>) =>
  Object.entries(pairs)
    .map(([key, value]) => `${key}=${count(value)}`)
    .join(" ")

/** A cell was cut: by which bound, how long its calls waited, how much compute it was charged, how many calls were in flight. */
export const cutLine = (input: { readonly session: string; readonly bound: string; readonly waitedMs: number; readonly computeMs: number; readonly inflight: number }) =>
  `kernel: cell cut session=${input.session} bound=${input.bound} ${counts({ waitedMs: input.waitedMs, computeMs: input.computeMs, inflight: input.inflight })}`

/** Why a worker is retired or killed under a cell. */
export type RetireWhy = "cut" | "cut-unheard" | "stop-unheard" | "cut-store-past-limit" | "compute" | "restore" | "snapshot"

/** A session's worker was retired, and why; `ms` from the cut's decision (or the step's start) to the worker's end. */
export const retiredLine = (input: { readonly session: string; readonly why: RetireWhy; readonly ms: number }) =>
  `kernel: worker retired session=${input.session} why=${input.why} ${counts({ ms: input.ms })}`

/** A worker was spawned and is ready: ms from spawn to ready, ms of its restore, the bindings restored and lost. */
export const readyLine = (input: { readonly session: string; readonly readyMs: number; readonly restoreMs: number; readonly restored: number; readonly lost: number }) =>
  `kernel: worker ready session=${input.session} ${counts({ readyMs: input.readyMs, restoreMs: input.restoreMs, restored: input.restored, lost: input.lost })}`

/**
 * A cell's end: the ms its bindings took to take and store (`saved` 0 when they took past its wait and were not
 * stored), how many bindings and bytes the snapshot frame held, and the bytes of bindings it wrote against the bytes
 * the session holds: a cell that changed nothing writes none. `crossed`: the bytes of the frames between the host and
 * the worker for the cell (its restore, when it started the worker, its run, its calls and its snapshot), which do
 * not grow with the bindings the session holds.
 */
export const endLine = (input: { readonly session: string; readonly snapshotMs: number; readonly bindings: number; readonly bytes: number; readonly saved: boolean; readonly written: number; readonly held: number; readonly crossed: number }) =>
  `kernel: cell ended session=${input.session} ${counts({ snapshotMs: input.snapshotMs, bindings: input.bindings, bytes: input.bytes, saved: Number(input.saved), written: input.written, held: input.held, crossed: input.crossed })}`

/**
 * A cell ended at its compute limit: the ms charged to compute, the ms its calls held it (paused), the ms before its
 * worker was ready (the call's arrival to the cell's start), and the calls in flight then.
 */
export const computeLine = (input: { readonly session: string; readonly computeMs: number; readonly pausedMs: number; readonly beforeReadyMs: number; readonly inflight: number }) =>
  `kernel: cell at its compute limit session=${input.session} ${counts({ computeMs: input.computeMs, pausedMs: input.pausedMs, beforeReadyMs: input.beforeReadyMs, inflight: input.inflight })}`
