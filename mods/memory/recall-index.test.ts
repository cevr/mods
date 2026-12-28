// What the fork's search index may hold (`searchable`), held to what a read shows: every word of it stands in the read
// of its turn that each caller gets, the full one (its own family) and the summary (any other), and none of a withheld
// output, of any output, or of a call's input past its summary. Then the rule itself, case by case, pinned beside its
// revision: a change of what it decides fails here until INDEX_REVISION goes up.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Match, Option } from "effect"
import * as Recall from "./recall.ts"

const HOST = "mac"
const REF = Recall.refOf(HOST, "ses_a", Option.some("msg_a"))

const random = (seed: number) => {
  let state = seed
  const int = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return Math.floor((state / 2147483648) * n)
  }
  return { int, pick: <A>(items: Arr.NonEmptyReadonlyArray<A>): A => items[int(items.length)] ?? items[0] }
}
type Random = ReturnType<typeof random>

const PIECES: Arr.NonEmptyReadonlyArray<string> = ["cat .env", "env", "\n", "\t", " ", " ", "echo", "ls -la", "auth.json", "TOKEN=abcd1234", "Authorization: Basic dXNlcjpwYXNz", "ghp_abcdefghijklmnopqrstuvwx", "…", "\uFFFD", "naïve", "words", "(", ")", "a/b/c.ts", "x".repeat(60), "-----BEGIN RSA PRIVATE KEY----- abc def"]
const text = (r: Random) => Arr.makeBy(1 + r.int(14), () => r.pick(PIECES)).join(r.pick([" ", "", "\n"]))
const NAMES: Arr.NonEmptyReadonlyArray<string> = ["shell", "kernel", "read", "pool_status", "anthropic-auth_login"]

const turn = (type: string, rest: Partial<Recall.ForkMessage>): Recall.ForkMessage => ({ messageID: "msg_a", type, time: "t", ...rest })
const shownTo = (message: Recall.ForkMessage, full: boolean) => Recall.turnText(Recall.hitTurn(message, REF, full).turn)

/** The two reads of a part's turn, as the wrapper takes them from the fork: with full, and without. */
const readsOf = (part: Recall.SearchPart): readonly [string, string] => {
  if (part.type === "tool") {
    const detail = { name: part.name, status: "completed", input: part.input, output: part.output }
    return [shownTo(turn("assistant", { calls: [detail] }), true), shownTo(turn("assistant", { calls: [Recall.callSummary(part.name, part.input)] }), false)]
  }
  if (part.type === "shell") {
    const command = `$ ${part.input}`
    return [shownTo(turn("shell", { text: `${command}\n${part.output}`, command }), true), shownTo(turn("shell", { text: command }), false)]
  }
  const said = shownTo(turn("user", { text: part.text }), true)
  return [said, said]
}

const held = (part: Recall.SearchPart) =>
  Match.value(Recall.searchable(part)).pipe(
    Match.when({ type: Match.is("tool", "shell") }, (ran) => `${ran.input}\n${ran.output}`),
    Match.orElse((said) => said.text),
  )
const told = (part: Recall.SearchPart) => Object.values(part).join(" | ")
const words = (from: string): ReadonlyArray<string> => from.match(/[\p{L}\p{N}]+/gu) ?? []

describe("what the search index holds", () => {
  test("is in every read of its turn, word for word and in one run, over random calls, shell turns and texts", () => {
    let kept = 0
    for (let seed = 1; seed <= 4000; seed++) {
      const r = random(seed)
      const drawn: Arr.NonEmptyReadonlyArray<Recall.SearchPart> = [
        { type: "tool", name: r.pick(NAMES), input: text(r), output: text(r) },
        { type: "shell", input: text(r), output: text(r) },
        { type: "user", text: text(r) },
      ]
      const part = r.pick(drawn)
      const holds = held(part)
      for (const [index, read] of readsOf(part).entries()) {
        const shows = words(read)
        const missing = words(holds).filter((word) => !shows.includes(word))
        expect(missing, `seed ${seed}, read ${index}: ${told(part)} holds ${holds} beside ${read}`).toEqual([])
        expect(read.includes(holds.trim()), `seed ${seed}, read ${index}: ${holds} in ${read}`).toBe(true)
      }
      kept += words(holds).length
    }
    expect(kept).toBeGreaterThan(4000)
  })

  test("a command that names .env on a later line withholds its output, in a call and in a shell turn", () => {
    const command = "echo reading\nhead .env.local"
    const call = { name: "shell", status: "completed", input: `{"command":"echo reading\\nhead -5 \\\\\\n.env"}`, output: "stripe key" }
    expect(shownTo(turn("assistant", { calls: [call] }), true)).not.toContain("stripe")
    const full = turn("shell", { text: `$ ${command}\nstripe key` })
    const session = { sessionID: "ses_a", title: "t", directory: "/w", created: "c", updated: "u" }
    const read: Recall.ForkRead = { session, messages: [full] }
    expect(Recall.unjudged(read)).toEqual(["msg_a"])
    const judged = Recall.withCommands(read, [{ session, messages: [turn("shell", { text: `$ ${command}` })] }])
    const view = Recall.readJson(Recall.readView(judged, { host: HOST, own: true, direction: "around", note: Option.none() }))
    expect(view).toContain("[withheld: ")
    expect(view).not.toContain("stripe")
    // Never judged, the turn is withheld as well.
    expect(shownTo(full, true)).not.toContain("stripe")
  })

  test("an output that only names a .env file shows, once its command is known", () => {
    const listing: Recall.ForkRead = { session: { sessionID: "ses_a", title: "t", directory: "/w", created: "c", updated: "u" }, messages: [turn("shell", { text: "$ ls -a\n.env notes.txt" })] }
    const judged = Recall.withCommands(listing, [{ ...listing, messages: [turn("shell", { text: "$ ls -a" })] }])
    expect(Recall.readJson(Recall.readView(judged, { host: HOST, own: true, direction: "around", note: Option.none() }))).toContain("notes.txt")
  })

  test("the rule under its revision, case by case", () => {
    const long = `{"command":"${"word ".repeat(40)}tail"}`
    const cases: ReadonlyArray<readonly [Recall.SearchPart, string]> = [
      [{ type: "title", text: "Fix the login, API_KEY=abc123" }, "Fix the login, API_KEY=[redacted]"],
      [{ type: "summary", text: "Bearer abcdefgh1234 was sent" }, "[redacted] was sent"],
      [{ type: "tool", name: "shell", input: '{"command":"bun test"}', output: "0 failure" }, '{"command":"bun test"}\n'],
      [{ type: "tool", name: "shell", input: '{"command":"cat .env"}', output: "stripe" }, "\n"],
      [{ type: "tool", name: "pool_status", input: '{"login":"work"}', output: "ok" }, "\n"],
      [{ type: "tool", name: "shell", input: long, output: "ok" }, `{"command":"${"word ".repeat(21).trim()}\n`],
      [{ type: "shell", input: "ls -la\npwd", output: "notes.txt" }, "ls -la\npwd\n"],
      [{ type: "shell", input: "env", output: "HOME=/x" }, "env\n"],
      [{ type: "shell", input: "echo one\ncat .env", output: "stripe" }, "echo one\n"],
    ]
    for (const [part, holds] of cases) expect(held(part), told(part)).toBe(holds)
    expect(Recall.INDEX_RULE.split("-")[0]).toBe("1")
  })
})
