// A unit's moves as the plugin reads them: a role's start from its call's
// step, and its hand-back from its last answer.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { BatchVerdict, batchVerdictOf, handBackOf, startOf } from "./unit-moves.ts"

describe("a role's start", () => {
  test("moves its unit to implement in its round, citing the document it starts from", () => {
    expect(startOf({ role: "implementor", run: "pc", unit: "auth", round: 1 })).toEqual(Option.some({ unit: "auth", to: "implement", round: 1, note: "spec" }))
    expect(startOf({ role: "implementor", run: "pc", unit: "auth", round: 3 })).toEqual(Option.some({ unit: "auth", to: "implement", round: 3, note: "findings-2" }))
  })

  test("a verifier's start moves nothing: it verifies a batch, whose units the orchestrator moves", () => {
    expect(startOf({ role: "verifier", run: "pc", unit: "batch-2", round: 1 })).toEqual(Option.none())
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

describe("a batch's verdict from its verifier's hand-back", () => {
  const id = "batch-u-1111111"
  const candidate = "b".repeat(40)
  const other = "c".repeat(40)
  const brief = `Base: ${"a".repeat(40)}\nHead: ${candidate}\n\n- u r1: head ${"1".repeat(40)}\n`
  const verdictOf = (words: string) => batchVerdictOf(id, brief, words)

  test("one verdict at the candidate, in any dress and among any other words, is that verdict", () => {
    for (const [word, verdict] of [["pass", "accepted"], ["issues", "changes"]] as const)
      for (const words of [
        `verifier ${id} r1: ${word} findings.md\nDigest: fine\nHead: ${candidate}`,
        `verifier ${id} r1: **${word}** findings.md\n**Head:** \`${candidate}\``,
        `**verifier ${id} r1: ${word}** \`findings.md\`\n**Head: ${candidate}**`,
        `The first run passed, had issues and was stuck.\n\n\`\`\`\nverifier ${id} r1: ${word}\nDigest: no issues, all pass\nHead: ${candidate}\nLeft: nothing\n\`\`\`\n\n| load | 5 | changes |`,
      ])
        expect(verdictOf(words)).toEqual(BatchVerdict.Given({ round: 1, verdict }))
  })

  test("anything else is no verdict, and says what the hand-back lacks", () => {
    const lacking: ReadonlyArray<readonly [string, string]> = [
      ["", "no line reads"],
      ["All laws pass.", "no line reads"],
      [`verifier ${id} r1: pass with two issues left\nHead: ${candidate}`, "no line reads"],
      [`verifier ${id} r1: pass, almost\nHead: ${candidate}`, "no line reads"],
      [`verifier ${id} r1: pass/issues\nHead: ${candidate}`, "no line reads"],
      [`verifier ${id} r1: pass nearly\nHead: ${candidate}`, "no line reads"],
      [`verifier batch-other r1: pass\nHead: ${candidate}`, `names batch-other, not ${id}`],
      [`verifier ${id} r1: blocked\nHead: ${candidate}`, "which is no verdict"],
      [`verifier ${id} r1: pass findings.md`, `no \`Head: ${candidate}\` line`],
      [`Head: ${candidate}\nverifier ${id} r1: pass`, `no \`Head: ${candidate}\` line`],
      [`verifier ${id} r1: pass\nHead: ${other}`, `names ${other}, not the candidate ${candidate}`],
      [`verifier ${id} r1: pass\nHead: ${candidate.slice(0, 12)}`, "is not one full commit"],
      [`verifier ${id} r1: pass\nHead: ${candidate} or so`, "is not one full commit"],
      [`verifier ${id} r1: pass\nHead: fork ${other}, mods ${candidate}`, "a pair of commits names no batch's candidate"],
    ]
    for (const [words, what] of lacking) expect(verdictOf(words)).toEqual(BatchVerdict.Missing({ what: expect.stringContaining(what) }))
  })
})
