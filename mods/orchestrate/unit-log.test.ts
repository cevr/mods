// A unit's moves as the plugin reads them: a role's start from its call's
// description, its hand-back from its last answer, and the unit dir from the
// paths either names.
import { describe, expect, test } from "bun:test"
import { handBackOf, startOf, unitDirsIn } from "./unit-log.ts"

describe("a role's start", () => {
  test("moves its unit to the role's state in the round its description names, citing the file it starts from", () => {
    expect(startOf("implementor", "implementor auth r1")).toEqual({ unit: "auth", to: "implement", round: 1, note: "spec.md" })
    // An agy worker started as an implementor moves its unit the same; as a planner (outside the machine), none.
    expect(startOf("agy", "implementor auth r1 — build it (lane: /x/auth)")).toEqual({ unit: "auth", to: "implement", round: 1, note: "spec.md" })
    expect(startOf("agy", "planner routing r1 — a routing plan")).toBeUndefined()
    expect(startOf("implementor", "implementor auth r3 (fresh)")).toEqual({ unit: "auth", to: "implement", round: 3, note: "round-2-findings.md" })
    // The lane tool's form, with a purpose (whose words may look like a round) and without, and the old (rift: …) form.
    expect(startOf("implementor", "implementor land-notices r2 — Land notices only when red, not r9 (lane: /x/land-notices)")).toEqual({ unit: "land-notices", to: "implement", round: 2, note: "round-1-findings.md" })
    expect(startOf("implementor", "implementor land-notices r1 (lane: /x/land-notices)")).toEqual({ unit: "land-notices", to: "implement", round: 1, note: "spec.md" })
    expect(startOf("implementor", "implementor land-notices r1 (rift: /x/land-notices)")).toEqual({ unit: "land-notices", to: "implement", round: 1, note: "spec.md" })
    // The lane note a lane's answer hands on, in its words now and before the rename (a session in flight holds either).
    for (const note of ["(lane: /code/.work/app/auth)", "(rift: /code/.rifts/app/auth)"])
      expect(startOf("implementor", `implementor auth r1 ${note}`)).toEqual({ unit: "auth", to: "implement", round: 1, note: "spec.md" })
    // The suffix form the guard routes too.
    expect(startOf("implementor", "pkg-lower r2 implementor")).toEqual({ unit: "pkg-lower", to: "implement", round: 2, note: "round-1-findings.md" })
  })

  test("a verifier's start moves nothing: it verifies a batch, whose units the orchestrator moves", () => {
    expect(startOf("verifier", "verifier batch-2 r1")).toBeUndefined()
    expect(startOf("verifier", "verifier auth r2")).toBeUndefined()
    expect(startOf("verifier", "closure-flake verifier r1 (Opus)")).toBeUndefined()
  })

  test("moves nothing for the worker, another agent, another role, no round, or prose", () => {
    expect(startOf("worker", "implementor auth r1")).toBeUndefined()
    expect(startOf("explore", "verifier auth r1")).toBeUndefined()
    expect(startOf("implementor", "verifier auth r1")).toBeUndefined()
    expect(startOf("implementor", "pkg-lower implementor")).toBeUndefined()
    expect(startOf("verifier", "Fix the verifier's timeout")).toBeUndefined()
    expect(startOf("verifier", "verifier Auth r1")).toBeUndefined()
    expect(startOf("verifier", undefined)).toBeUndefined()
  })
})

describe("a role's hand-back", () => {
  const dir = "/work/tmp/orchestrate/web/auth"

  test("moves its unit to verify (ready/done/verify) or blocked, citing its file and verdict", () => {
    expect(handBackOf("implementor", `implementor auth r1: ready ${dir}/round-1-request.md\nGate green.`)).toEqual({
      role: "implementor",
      unit: "auth",
      round: 1,
      verdict: "ready",
      transition: { unit: "auth", to: "verify", round: 1, note: "round-1-request.md ready" },
      file: `${dir}/round-1-request.md`,
    })
    expect(handBackOf("implementor", `implementor auth r1: done ${dir}/round-1-request.md`)?.transition).toEqual({
      unit: "auth",
      to: "verify",
      round: 1,
      note: "round-1-request.md done",
    })
    expect(handBackOf("implementor", `implementor auth r1: verify ${dir}/round-1-request.md`)?.transition).toEqual({
      unit: "auth",
      to: "verify",
      round: 1,
      note: "round-1-request.md verify",
    })
    expect(handBackOf("implementor", `implementor auth r1: blocked ${dir}/blocked.md`)?.transition).toEqual({ unit: "auth", to: "blocked", round: 1, note: "blocked.md blocked" })
  })

  test("a verifier's hand-back moves nothing, whatever its verdict: the orchestrator routes each unit from the batch's findings", () => {
    const run = "/work/tmp/orchestrate/web"
    for (const verdict of ["accepted", "changes", "stuck", "blocked"])
      expect(handBackOf("verifier", `verifier batch-2 r1: ${verdict} ${run}/batch-2-findings.md`)).toEqual({ role: "verifier", unit: "batch-2", round: 1, verdict, transition: undefined, file: `${run}/batch-2-findings.md` })
    expect(handBackOf("verifier", `verifier auth r2: changes ${dir}/round-2-findings.md`)?.transition).toBeUndefined()
    // The skill's words: `pass` is the record's `accepted` (the verified ref's trigger), `issues` its `changes`.
    expect(handBackOf("verifier", `verifier batch-2 r1: pass ${run}/batch-2-findings.md`)?.verdict).toBe("accepted")
    expect(handBackOf("verifier", `verifier batch-2 r1: issues ${run}/batch-2-findings.md`)?.verdict).toBe("changes")
  })

  test("an agy worker's line is read as the step it names: an implementor's moves its unit, a verifier's verdict is taken; a planner's is none", () => {
    const run = "/work/tmp/orchestrate/web"
    expect(handBackOf("agy", `implementor auth r1: ready ${dir}/round-1-request.md`)).toEqual({
      role: "implementor",
      unit: "auth",
      round: 1,
      verdict: "ready",
      transition: { unit: "auth", to: "verify", round: 1, note: "round-1-request.md ready" },
      file: `${dir}/round-1-request.md`,
    })
    const verdict = `verifier batch-2 r1: pass ${run}/batch-2-findings.md`
    expect(handBackOf("agy", verdict)).toEqual(handBackOf("verifier", verdict))
    expect(handBackOf("agy", verdict)).toMatchObject({ role: "verifier", verdict: "accepted" })
    // A planner works outside the machine: its hand-back moves nothing and is no step's.
    expect(handBackOf("agy", `planner routing r1: ready ${run}/routing/plan.md`)).toBeUndefined()
  })

  test("the line may sit after blank lines, in backticks or bold", () => {
    expect(handBackOf("implementor", `\n\n\`implementor auth r1: ready ${dir}/round-1-request.md\``)?.file).toBe(`${dir}/round-1-request.md`)
    expect(handBackOf("implementor", `**implementor auth r1: blocked** ${dir}/blocked.md`)?.transition?.to).toBe("blocked")
    expect(handBackOf("implementor", "implementor auth r1: ready")).toEqual({ role: "implementor", unit: "auth", round: 1, verdict: "ready", transition: { unit: "auth", to: "verify", round: 1, note: "ready" }, file: undefined })
  })

  test("is none for another role's line, a line that is not first, or an answer that is not a hand-back", () => {
    expect(handBackOf("implementor", `verifier auth r1: accepted ${dir}/round-1-findings.md`)).toBeUndefined()
    expect(handBackOf("worker", `implementor auth r1: ready ${dir}/round-1-request.md`)).toBeUndefined()
    expect(handBackOf("implementor", `Done.\nimplementor auth r1: ready ${dir}/round-1-request.md`)).toBeUndefined()
    expect(handBackOf("implementor", "implementor auth r1: still working")).toBeUndefined()
    expect(handBackOf("verifier", "verifier auth r1: approved")).toBeUndefined()
    expect(handBackOf("verifier", undefined)).toBeUndefined()
  })
})

describe("the unit dirs a text names", () => {
  test("are the paths up to the unit's segment, in order, each once", () => {
    const prompt = [
      "Spec: /work/tmp/orchestrate/web/auth/spec.md (round 1).",
      "Findings: `~/work/tmp/orchestrate/web/auth/round-1-findings.md`, and /work/tmp/orchestrate/web/auth/state.md.",
      "Relative: tmp/orchestrate/web/auth/round-2-request.md; unrelated /work/tmp/orchestrate/web/tabs/spec.md",
    ].join("\n")
    expect(unitDirsIn(prompt, "auth")).toEqual(["/work/tmp/orchestrate/web/auth", "~/work/tmp/orchestrate/web/auth", "tmp/orchestrate/web/auth"])
  })

  test("take the last segment when the run shares the unit's name; none when no path names it", () => {
    expect(unitDirsIn("/r/tmp/orchestrate/auth/auth/spec.md", "auth")).toEqual(["/r/tmp/orchestrate/auth/auth"])
    expect(unitDirsIn("Fix auth in /r/src/login.ts", "auth")).toEqual([])
    expect(unitDirsIn(undefined, "auth")).toEqual([])
  })
})
