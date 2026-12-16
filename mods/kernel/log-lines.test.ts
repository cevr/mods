import { describe, expect, test } from "bun:test"
import { computeLine, cutLine, endLine, readyLine, retiredLine } from "./log-lines.ts"

describe("the kernel's log lines", () => {
  test("each names its session and counts, in whole ms", () => {
    expect(cutLine({ session: "ses_a", bound: "waiting", waitedMs: 4006.4, computeMs: 76, inflight: 32 })).toBe(
      "kernel: cell cut session=ses_a bound=waiting waitedMs=4006 computeMs=76 inflight=32",
    )
    expect(retiredLine({ session: "ses_a", why: "restore", ms: 2.6 })).toBe("kernel: worker retired session=ses_a why=restore ms=3")
    expect(readyLine({ session: "ses_a", readyMs: 144, restoreMs: 0, restored: 12, lost: 1 })).toBe(
      "kernel: worker ready session=ses_a readyMs=144 restoreMs=0 restored=12 lost=1",
    )
    expect(endLine({ session: "ses_a", snapshotMs: 41.2, bindings: 402, bytes: 2_179, saved: true, written: 512, held: 104_857_600, crossed: 3_310 })).toBe(
      "kernel: cell ended session=ses_a snapshotMs=41 bindings=402 bytes=2179 saved=1 written=512 held=104857600 crossed=3310",
    )
    expect(endLine({ session: "ses_a", snapshotMs: 30_004, bindings: 0, bytes: 0, saved: false, written: 0, held: 0, crossed: 0 })).toBe(
      "kernel: cell ended session=ses_a snapshotMs=30004 bindings=0 bytes=0 saved=0 written=0 held=0 crossed=0",
    )
    expect(computeLine({ session: "ses_a", computeMs: 30_000, pausedMs: 120, beforeReadyMs: -5, inflight: 0 })).toBe(
      "kernel: cell at its compute limit session=ses_a computeMs=30000 pausedMs=120 beforeReadyMs=0 inflight=0",
    )
  })
})
