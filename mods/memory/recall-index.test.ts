// What the fork's search index takes of a text (`searchable`), held to what the reads show: the first class stands in the
// read of its turn that each caller gets, the second in the full one (the caller's own family), and the two together hold
// every word the full read shows, whole. Which class a caller's search names (`narrowingOf`) is held to the scope rule.
// Then the rule itself, case by case, pinned beside its revision: a change of what it decides fails here until
// INDEX_REVISION goes up.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Boolean as Bool, Match, Option } from "effect"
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

const FIELDS = ["name", "text", "input", "output"] as const
const piecesOf = (part: Recall.SearchPart, name: string) => {
  const indexed = Recall.searchable(part)
  return FIELDS.flatMap((field) => Option.getOrElse(Option.fromUndefinedOr(indexed[field]), () => [])).flatMap((piece) => Bool.match(piece.class === name, { onTrue: () => [piece.text], onFalse: () => [] }))
}
const told = (part: Recall.SearchPart) => Object.values(part).join(" | ")
const words = (from: string): ReadonlyArray<string> => from.match(/[\p{L}\p{N}]+/gu) ?? []
/** A read without the marks that stand in it for what it withholds, and a call's status. */
const bare = (read: string) => read.replaceAll("completed", " ").replace(/\[withheld: [^\]]*\]/g, " ")
const nameOf = (part: Recall.SearchPart) => Match.value(part).pipe(Match.when({ type: "tool" }, (call) => call.name), Match.orElse(() => ""))

describe("what the search index takes", () => {
  test("each class is in the reads that show it, in one run, and both hold every word of a full read, over random calls, shell turns and texts", () => {
    const kept = { said: 0, full: 0 }
    for (let seed = 1; seed <= 6000; seed++) {
      const r = random(seed)
      const drawn: Arr.NonEmptyReadonlyArray<Recall.SearchPart> = [
        { type: "tool", name: r.pick(NAMES), input: text(r), output: text(r) },
        { type: "shell", input: text(r), output: text(r) },
        { type: "user", text: text(r) },
      ]
      const part = r.pick(drawn)
      const [turnFull, line] = readsOf(part)
      const full = `${nameOf(part)} ${turnFull}`
      const [said, rest] = [piecesOf(part, Recall.SAID), piecesOf(part, Recall.FULL)]
      const at = `seed ${seed}: ${told(part)} gives ${said.join(" + ")} and ${rest.join(" + ")} beside ${line} and ${full}`
      for (const piece of said) expect([line.includes(piece.trim()), full.includes(piece.trim())], at).toEqual([true, true])
      for (const piece of rest) expect(full.includes(piece.trim()), at).toBe(true)
      const found = new Set([...said, ...rest].flatMap(words))
      expect(words(bare(full)).filter((word) => !found.has(word)), at).toEqual([])
      // Whole words: a word of a piece is a word of the read.
      const shown = new Set(words(full))
      expect([...found].filter((word) => !shown.has(word)), at).toEqual([])
      kept.said += said.length
      kept.full += rest.length
    }
    expect(Math.min(kept.said, kept.full)).toBeGreaterThan(1500)
  })

  test("a search names the full class for exactly the sessions a read shows in full", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed)
      const nodes = Arr.makeBy(8, (n): Recall.SessionNode => ({ id: `ses_${n}`, projectID: r.pick(["p", "q"]), parentID: Option.map(Option.liftPredicate(n, (at) => at > 0 && r.int(3) > 0), (at) => `ses_${r.int(at)}`) }))
      const chain = (id: Option.Option<string>): ReadonlyArray<Recall.SessionNode> => Option.match(Option.flatMap(id, (each) => Arr.findFirst(nodes, (node) => node.id === each)), { onNone: () => [], onSome: (node) => [node, ...chain(node.parentID)] })
      for (const caller of nodes)
        for (const target of nodes) {
          const above = chain(Option.some(target.id))
          const { extra } = Recall.narrowingOf(caller.id)
          expect(above.some((node) => extra.some((each) => each.under.includes(node.id)))).toBe(Recall.fullFor(Recall.access(caller, above, true), true))
        }
    }
  })

  test("an answer is taken as it is only from an index this rule decided whole", () => {
    const answer = (rules: Record<string, string>, pending: boolean): Recall.ForkSearch => ({ results: [], decided: { rules, pending } })
    expect(Recall.isDecided(answer({ memory: Recall.INDEX_RULE, other: "1" }, false), "memory")).toBe(true)
    expect(Recall.isDecided(answer({ memory: Recall.INDEX_RULE }, true), "memory")).toBe(false)
    expect(Recall.isDecided(answer({ memory: "1-1" }, false), "memory")).toBe(false)
    expect(Recall.isDecided(answer({ other: Recall.INDEX_RULE }, false), "memory")).toBe(false)
    expect(Recall.isDecided({ results: [] }, "memory")).toBe(false)
    expect(Option.isSome(Recall.partialNote(answer({}, true)))).toBe(true)
    expect(Option.isNone(Recall.partialNote(answer({ memory: Recall.INDEX_RULE }, false)))).toBe(true)
  })

  test("a call whose command is only env shows no output, and neither does its search", () => {
    const calls: ReadonlyArray<readonly [string, string, boolean]> = [
      ["shell", '{"command":"env"}', true],
      ["shell", '{"command":" env ","timeout":5}', true],
      ["shell", '{"command":"cd /tmp\\nenv"}', true],
      ["shell", '{"command":"env\\nls"}', true],
      ["kernel", String.raw`{"code":"await tools.shell({ command: \"env\" })"}`, true],
      ["shell", '{"command":"env FOO=1 bun test"}', false],
      ["grep", '{"pattern":"env","path":"src"}', false],
      ["shell", '{"command":"cat environment.md"}', false],
    ]
    for (const [name, input, hides] of calls) {
      const read = shownTo(turn("assistant", { calls: [{ name, status: "completed", input, output: "HOMEZ=/x" }] }), true)
      expect(read.includes("HOMEZ"), input).toBe(!hides)
      expect(piecesOf({ type: "tool", name, input, output: "HOMEZ=/x" }, Recall.FULL).join(" ").includes("HOMEZ"), input).toBe(!hides)
    }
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
    const cases: ReadonlyArray<readonly [Recall.SearchPart, said: string, full: string]> = [
      [{ type: "title", text: "Fix the login, API_KEY=abc123" }, "Fix the login, API_KEY=[redacted]", ""],
      [{ type: "summary", text: "Bearer abcdefgh1234 was sent" }, "[redacted] was sent", ""],
      [{ type: "tool", name: "shell", input: '{"command":"bun test"}', output: "0 failure" }, 'shell|{"command":"bun test"}', "0 failure"],
      [{ type: "tool", name: "shell", input: '{"command":"cat .env"}', output: "stripe" }, "shell", '{"command":"cat .env"}'],
      [{ type: "tool", name: "pool_status", input: '{"login":"work"}', output: "ok" }, "pool_status", ""],
      [{ type: "tool", name: "shell", input: long, output: "ok" }, `shell|{"command":"${"word ".repeat(21).trim()}`, ` ${"word ".repeat(19)}tail"}|ok`],
      [{ type: "tool", name: "shell", input: `{"command":"${"word ".repeat(30)}; cat .env"}`, output: "stripe" }, `shell|{"command":"${"word ".repeat(21).trim()}`, ` ${"word ".repeat(9)}; cat .env"}`],
      [{ type: "shell", input: "ls -la\npwd", output: "notes.txt" }, "ls -la\npwd", "notes.txt"],
      [{ type: "shell", input: "env", output: "HOME=/x" }, "env", ""],
      [{ type: "shell", input: "echo one\ncat .env", output: "stripe" }, "echo one", ""],
    ]
    for (const [part, said, full] of cases) expect([piecesOf(part, Recall.SAID).join("|"), piecesOf(part, Recall.FULL).join("|")], told(part)).toEqual([said, full])
    expect(Recall.INDEX_RULE.split("-")[0]).toBe("2")
  })
})
