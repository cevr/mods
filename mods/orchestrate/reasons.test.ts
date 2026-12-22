// A reason's shared type and its checks (reasons.ts): the public payload decoded to a closed union and encoded once to
// its canonical pointer, decoded strictly back; the kinds not shipped refused by name. The evidence reader on real files
// is node/evidence.test.ts (the domain fence keeps node:*, bun and the test helpers out of the root).
import { describe, expect, test } from "bun:test"
import { Option, Result } from "effect"
import { anchorsOf, EVIDENCE_ROOT, pointerOf, receiptPathOf, type Referent, type ReferentInput, reasonFrom, type Refusal, referentIn, referentOf } from "./reasons.ts"

const why = <A>(result: Result.Result<A, Refusal>): string => Result.match(result, { onFailure: (refusal) => refusal.reason, onSuccess: () => "taken" })

describe("the reason payload", () => {
  test("each class takes its kinds (a guarantee: the evidence a close rests on); a kind not shipped is refused naming the unit that brings it", () => {
    const cases: ReadonlyArray<readonly ["guarantee" | "dependency" | "measured", ReferentInput, string]> = [
      ["guarantee", { kind: "invariant", id: "one-writer" }, "taken"],
      ["guarantee", { kind: "spec-item", id: "s1" }, "a spec-item referent is not available yet: it ships with spec-items (unit C)"],
      ["guarantee", { kind: "commitment", id: "a" }, "taken"],
      ["guarantee", { kind: "commit", id: "abc1234" }, "taken"],
      ["guarantee", { kind: "commit", id: "main" }, "the commit id is not a commit (7 to 40 lower-case hex); the value is not repeated"],
      ["dependency", { kind: "commit", id: "abc1234" }, "a dependency reason takes a referent of kind commitment or unit or owner-question; commit is not one"],
      ["guarantee", { kind: "owner-question", id: "ses_a:q1" }, "taken"],
      ["guarantee", { kind: "owner-question", id: "q1" }, "the owner-question id is not a question's ref (<session>:<question id>) or, for one asked in this session, its id (q<n>); the value is not repeated"],
      ["dependency", { kind: "commitment", id: "a" }, "taken"],
      ["dependency", { kind: "unit", id: "u1" }, "taken"],
      ["dependency", { kind: "owner-question", id: "ses_a:q1" }, "taken"],
      ["measured", { kind: "owner-question", id: "ses_a:q1" }, "a measured reason takes a referent of kind receipt; owner-question is not one"],
      ["dependency", { kind: "receipt", path: `${EVIDENCE_ROOT}/r/x.json` }, "a dependency reason takes a referent of kind commitment or unit or owner-question; receipt is not one"],
      ["measured", { kind: "receipt", path: `${EVIDENCE_ROOT}/r/x.json` }, "taken"],
      ["measured", { kind: "invariant", id: "x" }, "a measured reason takes a referent of kind receipt; invariant is not one"],
    ]
    expect(cases.map(([reasonClass, referent]) => why(reasonFrom(reasonClass, referent)))).toEqual(cases.map(([, , expected]) => expected))
  })

  test("a bare owner question id is the asking session's; a ref names its own", () => {
    const asker = Option.some("ses_root")
    const inputs: ReadonlyArray<ReferentInput> = [{ kind: "owner-question", id: "q282" }, { kind: "owner-question", id: "ses_other:q3" }]
    const pointers = inputs.map((each) => Result.map(reasonFrom("guarantee", each, asker), (reason) => pointerOf(reason.referent)))
    expect(pointers).toEqual([Result.succeed("owner-question/ses_root:q282"), Result.succeed("owner-question/ses_other:q3")])
  })

  test("an id is a slug and a receipt a normalised path under the evidence root; neither is repeated in a refusal", () => {
    const refusals = [
      reasonFrom("dependency", { kind: "commitment", id: "has space" }),
      reasonFrom("dependency", { kind: "commitment", id: "" }),
      reasonFrom("measured", { kind: "receipt", path: "elsewhere/x.json" }),
      reasonFrom("measured", { kind: "receipt", path: `${EVIDENCE_ROOT}/../x.json` }),
      reasonFrom("measured", { kind: "receipt", path: `${EVIDENCE_ROOT}/./x.json` }),
      reasonFrom("measured", { kind: "receipt", path: `/${EVIDENCE_ROOT}/x.json` }),
      reasonFrom("measured", { kind: "receipt", path: `${EVIDENCE_ROOT}//x.json` }),
      reasonFrom("measured", { kind: "receipt", path: `${EVIDENCE_ROOT}/${"x".repeat(600)}` }),
    ].map(why)
    expect(refusals.filter((each) => each === "taken")).toEqual([])
    expect(refusals.filter((each) => each.includes("has space") || each.includes(`${EVIDENCE_ROOT}/..`) || each.includes("xxxx"))).toEqual([])
  })

  test("the pointer is encoded once and decoded strictly: every taken referent round-trips, anything else decodes to none", () => {
    const referents: ReadonlyArray<Referent> = [
      { kind: "invariant", id: "one-writer" },
      { kind: "commitment", id: "a.b_c-1" },
      { kind: "owner-question", id: "ses_a:q1" },
      { kind: "receipt", path: `${EVIDENCE_ROOT}/run-1/check.json` },
    ]
    expect(referents.map((each) => referentOf(pointerOf(each)))).toEqual(referents.map(Option.some))
    expect(referents.map(pointerOf)).toEqual(["invariant/one-writer", "commitment/a.b_c-1", "owner-question/ses_a:q1", `receipt/${EVIDENCE_ROOT}/run-1/check.json`])
    const malformed = ["", "invariant/", "invariant/has space", "nothing/x", "ask/q1", "owner-question/q1", "commitment/a:b", " invariant/x", "commitment/a/b", "receipt/elsewhere/x", `receipt/${EVIDENCE_ROOT}/../x`, `invariant/${"x".repeat(600)}`]
    expect(malformed.map(referentOf)).toEqual(malformed.map(() => Option.none()))
  })
})


describe("a receipt's path in the checkout's form", () => {
  const checkout = "/nonexistent/receipt-checkout"
  test("an absolute path inside the checkout, a leading ./ and spaces are the checkout-relative path; one outside stays as given and is refused", () => {
    const inside = `${EVIDENCE_ROOT}/r1/receipt.json`
    for (const written of [`${checkout}/${inside}`, `${checkout}//${inside}`.replace("//", "/"), `./${inside}`, `././${inside}`, ` ${inside}`]) expect(receiptPathOf(written, `${checkout}/`)).toBe(inside)
    const outside = `/nonexistent/elsewhere/${inside}`
    expect(receiptPathOf(outside, checkout)).toBe(outside)
    expect(why(reasonFrom("measured", { kind: "receipt", path: receiptPathOf(outside, checkout) }))).toContain("checkout-relative path")
    expect(referentIn({ kind: "commitment", id: " a1 " }, checkout)).toEqual({ kind: "commitment", id: "a1" })
  })
})

describe("a declared document's headings, as an invariant's anchor names one", () => {
  test("are the anchors a Markdown renderer makes, outside fenced code", () => {
    const text = ["# Scratch project", "text", "## One writer, always!", "```", "# not a heading", "```", "### The guarantee ###", "#no-space", "  # indented"].join("\n")
    expect(anchorsOf(text)).toEqual(["scratch-project", "one-writer-always", "the-guarantee"])
  })
})
