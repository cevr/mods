import { describe, expect, test } from "bun:test"
import { computeLine, cutLine, readyLine, retiredLine } from "./log-lines.ts"

describe("the kernel's log lines", () => {
  test("each names its session and counts, in whole ms", () => {
    expect(cutLine({ session: "ses_a", bound: "waiting", waitedMs: 4006.4, computeMs: 76, inflight: 32 })).toBe(
      "kernel: cell cut session=ses_a bound=waiting waitedMs=4006 computeMs=76 inflight=32",
    )
    expect(retiredLine({ session: "ses_a", why: "restore", ms: 2.6 })).toBe("kernel: worker retired session=ses_a why=restore ms=3")
    expect(readyLine({ session: "ses_a", readyMs: 144, restoreMs: 0, restored: 12, lost: 1 })).toBe(
      "kernel: worker ready session=ses_a readyMs=144 restoreMs=0 restored=12 lost=1",
    )
    expect(computeLine({ session: "ses_a", computeMs: 30_000, pausedMs: 120, beforeReadyMs: -5, inflight: 0 })).toBe(
      "kernel: cell at its compute limit session=ses_a computeMs=30000 pausedMs=120 beforeReadyMs=0 inflight=0",
    )
  })
})
