// A unit's moves as the plugin reads them: a role's start from its call's
// description, and its hand-back from its last answer.
import { describe, expect, test } from "bun:test"
import { handBackOf, startOf } from "./unit-moves.ts"

describe("a role's start", () => {
  test("moves its unit to the role's state in the round its description names, citing the document it starts from", () => {
    expect(startOf("implementor", "implementor auth r1")).toEqual({ unit: "auth", to: "implement", round: 1, note: "spec" })
    // An agy worker started as an implementor moves its unit the same; as a planner (outside the machine), none.
    expect(startOf("agy", "implementor auth r1 — build it (lane: /x/auth)")).toEqual({ unit: "auth", to: "implement", round: 1, note: "spec" })
    expect(startOf("agy", "planner routing r1 — a routing plan")).toBeUndefined()
    expect(startOf("implementor", "implementor auth r3 (fresh)")).toEqual({ unit: "auth", to: "implement", round: 3, note: "findings-2" })
    // The lane tool's form, with a purpose (whose words may look like a round) and without, and the old (rift: …) form.
    expect(startOf("implementor", "implementor land-notices r2 — Land notices only when red, not r9 (lane: /x/land-notices)")).toEqual({ unit: "land-notices", to: "implement", round: 2, note: "findings-1" })
    expect(startOf("implementor", "implementor land-notices r1 (lane: /x/land-notices)")).toEqual({ unit: "land-notices", to: "implement", round: 1, note: "spec" })
    expect(startOf("implementor", "implementor land-notices r1 (rift: /x/land-notices)")).toEqual({ unit: "land-notices", to: "implement", round: 1, note: "spec" })
    // The lane note a lane's answer hands on, in its words now and before the rename (a session in flight holds either).
    for (const note of ["(lane: /code/.work/app/auth)", "(rift: /code/.rifts/app/auth)"])
      expect(startOf("implementor", `implementor auth r1 ${note}`)).toEqual({ unit: "auth", to: "implement", round: 1, note: "spec" })
    // The suffix form the guard routes too.
    expect(startOf("implementor", "pkg-lower r2 implementor")).toEqual({ unit: "pkg-lower", to: "implement", round: 2, note: "findings-1" })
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
  const dir = "web/auth"

  test("moves its unit to verify (ready/done/verify) or blocked, citing its document and verdict", () => {
    expect(handBackOf("implementor", `implementor auth r1: ready ${dir}/request-1\nGate green.`)).toEqual({
      role: "implementor",
      unit: "auth",
      round: 1,
      verdict: "ready",
      transition: { unit: "auth", to: "verify", round: 1, note: "request-1 ready" },
      file: `${dir}/request-1`,
    })
    expect(handBackOf("implementor", `implementor auth r1: done ${dir}/request-1`)?.transition).toEqual({
      unit: "auth",
      to: "verify",
      round: 1,
      note: "request-1 done",
    })
    expect(handBackOf("implementor", `implementor auth r1: verify ${dir}/request-1`)?.transition).toEqual({
      unit: "auth",
      to: "verify",
      round: 1,
      note: "request-1 verify",
    })
    expect(handBackOf("implementor", `implementor auth r1: blocked ${dir}/blocked`)?.transition).toEqual({ unit: "auth", to: "blocked", round: 1, note: "blocked blocked" })
  })

  test("a verifier's hand-back moves nothing, whatever its verdict: the orchestrator routes each unit from the batch's findings", () => {
    const run = "web"
    for (const verdict of ["accepted", "changes", "stuck", "blocked"])
      expect(handBackOf("verifier", `verifier batch-2 r1: ${verdict} ${run}/findings-batch-2`)).toEqual({ role: "verifier", unit: "batch-2", round: 1, verdict, transition: undefined, file: `${run}/findings-batch-2` })
    expect(handBackOf("verifier", `verifier auth r2: changes ${dir}/findings-2`)?.transition).toBeUndefined()
    // The skill's words: `pass` is the record's `accepted` (the verified ref's trigger), `issues` its `changes`.
    expect(handBackOf("verifier", `verifier batch-2 r1: pass ${run}/findings-batch-2`)?.verdict).toBe("accepted")
    expect(handBackOf("verifier", `verifier batch-2 r1: issues ${run}/findings-batch-2`)?.verdict).toBe("changes")
  })

  test("an agy worker's line is read as the step it names: an implementor's moves its unit, a verifier's verdict is taken; a planner's is none", () => {
    const run = "web"
    expect(handBackOf("agy", `implementor auth r1: ready ${dir}/request-1`)).toEqual({
      role: "implementor",
      unit: "auth",
      round: 1,
      verdict: "ready",
      transition: { unit: "auth", to: "verify", round: 1, note: "request-1 ready" },
      file: `${dir}/request-1`,
    })
    const verdict = `verifier batch-2 r1: pass ${run}/findings-batch-2`
    expect(handBackOf("agy", verdict)).toEqual(handBackOf("verifier", verdict))
    expect(handBackOf("agy", verdict)).toMatchObject({ role: "verifier", verdict: "accepted" })
    // A planner works outside the machine: its hand-back moves nothing and is no step's.
    expect(handBackOf("agy", `planner routing r1: ready ${run}/routing/plan`)).toBeUndefined()
  })

  test("the line may sit after blank lines, in backticks or bold", () => {
    expect(handBackOf("implementor", `\n\n\`implementor auth r1: ready ${dir}/request-1\``)?.file).toBe(`${dir}/request-1`)
    expect(handBackOf("implementor", `**implementor auth r1: blocked** ${dir}/blocked`)?.transition?.to).toBe("blocked")
    expect(handBackOf("implementor", "implementor auth r1: ready")).toEqual({ role: "implementor", unit: "auth", round: 1, verdict: "ready", transition: { unit: "auth", to: "verify", round: 1, note: "ready" }, file: undefined })
  })

  test("is none for another role's line or an answer that is not a hand-back", () => {
    expect(handBackOf("implementor", `verifier auth r1: accepted ${dir}/findings-1`)).toBeUndefined()
    expect(handBackOf("worker", `implementor auth r1: ready ${dir}/request-1`)).toBeUndefined()
    expect(handBackOf("implementor", "implementor auth r1: still working")).toBeUndefined()
    expect(handBackOf("verifier", "verifier auth r1: approved")).toBeUndefined()
    expect(handBackOf("verifier", undefined)).toBeUndefined()
  })

  // Seen 2026-12-20: three verifiers' passes went unrecorded, their final message opening with progress lines, a code fence or a line of their own.
  test("reads the hand-back line wherever the last answer holds it, the last one when it holds several", () => {
    expect(handBackOf("verifier", `Waiting.\n\nWaiting for the gate.\n\nverifier batch-a r1: pass ${dir}/findings-1\nDigest: fine`)).toMatchObject({ role: "verifier", unit: "batch-a", round: 1, verdict: "accepted", file: `${dir}/findings-1` })
    expect(handBackOf("verifier", "```\nverifier batch-a r2: issues\nDigest: two failures\n```")).toMatchObject({ unit: "batch-a", round: 2, verdict: "changes" })
    expect(handBackOf("verifier", "pass: batch-a\nverifier batch-a r2: pass (revision 3)")).toMatchObject({ round: 2, verdict: "accepted" })
    expect(handBackOf("implementor", `implementor auth r1: blocked ${dir}/b\nlater:\nimplementor auth r1: ready ${dir}/request-1`)?.transition?.to).toBe("verify")
    expect(handBackOf("implementor", "I told the verifier: verifier auth r1: pass")).toBeUndefined()
  })
})
