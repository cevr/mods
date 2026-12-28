// Recall's laws: the scope rule over random session trees, and that no known-shape secret leaves either tool
// unmasked nor any answer passes the cap. Every secret here is invented by a seeded generator: no key of any account.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Boolean as Bool, Option } from "effect"
import * as Recall from "./recall.ts"

/** A seeded generator (a linear congruential one): the same seed draws the same trees and texts. */
const random = (seed: number) => {
  let state = seed
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
  const int = (n: number) => Math.floor(next() * n)
  const pick = <A>(items: Arr.NonEmptyReadonlyArray<A>): A => Option.getOrElse(Arr.get(items, int(items.length)), () => Arr.headNonEmpty(items))
  return { next, int, pick }
}
type Random = ReturnType<typeof random>

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"

/** A random body of `n` characters with a digit and a capital in every five, as a key's random part has. */
const body = (r: Random, n: number, alphabet = ALNUM) =>
  Array.from({ length: n }, (_, i) => {
    const from = [alphabet, "0123456789", alphabet, alphabet.slice(0, 26), alphabet][i % 5] ?? alphabet
    return from.charAt(r.int(from.length))
  }).join("")

/** A random session tree: each session a root or the child of an earlier one, children in their parent's project. */
const tree = (r: Random, size: number): ReadonlyArray<Recall.SessionNode> => {
  const nodes: Array<Recall.SessionNode> = []
  for (let i = 0; i < size; i++) {
    const parent = Option.flatMap(Arr.head(nodes), () => Option.liftPredicate(nodes, () => r.next() < 0.7)).pipe(Option.flatMap((all) => Arr.get(all, r.int(all.length))))
    nodes.push({
      id: `ses_${i}`,
      parentID: Option.map(parent, (each) => each.id),
      projectID: Option.match(parent, { onNone: () => `project_${r.int(3)}`, onSome: (each) => each.projectID }),
    })
  }
  return nodes
}

/** The target and its ancestors, as the wrapper reads them. */
const chainIn = (nodes: ReadonlyArray<Recall.SessionNode>, id: string): ReadonlyArray<Recall.SessionNode> => {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const chain: Array<Recall.SessionNode> = []
  let next = Option.fromUndefinedOr(byId.get(id))
  while (Option.isSome(next)) {
    chain.push(next.value)
    next = Option.flatMap(next.value.parentID, (parent) => Option.fromUndefinedOr(byId.get(parent)))
  }
  return chain
}

/** The oracle: whether `target` is `caller` or below it, walked from the caller down. */
const below = (nodes: ReadonlyArray<Recall.SessionNode>, caller: string, target: string): boolean => {
  const children = (id: string) => nodes.flatMap((node) => Arr.filter([node.id], () => Option.contains(node.parentID, id)))
  const seen = new Set<string>()
  const walk = (id: string): void => {
    seen.add(id)
    children(id).forEach(walk)
  }
  walk(caller)
  return seen.has(target)
}

/** The side of the law a pair reaches. */
const sideOf = (child: boolean, family: boolean, sameProject: boolean, all: boolean): string =>
  Bool.match(child, {
    onTrue: () => Bool.match(family, { onTrue: () => "child-in", onFalse: () => "child-out" }),
    onFalse: () => [[family, "root-family"], [sameProject, "root-project"], [all, "root-all"]].flatMap(([on, side]) => Arr.filter([String(side)], () => on === true)).at(0) ?? "root-other",
  })

/** One caller and target of a tree against the oracle. */
const checkPair = (nodes: ReadonlyArray<Recall.SessionNode>, caller: Recall.SessionNode, target: Recall.SessionNode, all: boolean, label: string, reached: Map<string, number>) => {
  const grant = Recall.access(caller, chainIn(nodes, target.id), all)
  const family = below(nodes, caller.id, target.id)
  const child = Option.isSome(caller.parentID)
  const sameProject = target.projectID === caller.projectID
  const expected = Bool.match(child, { onTrue: () => family, onFalse: () => family || all || sameProject })
  expect(Recall.granted(grant), `${label}: ${caller.id} reads ${target.id} (all ${all})`).toBe(expected)
  expect(Recall.fullFor(grant, true)).toBe(family)
  const side = sideOf(child, family, sameProject, all)
  reached.set(side, (reached.get(side) ?? 0) + 1)
}

describe("the scope rule", () => {
  test("law (a): over random trees, a child reads exactly its own subtree; a root its family and its project, and every project when it asks", () => {
    const reached = new Map<string, number>()
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed)
      const nodes = tree(r, 2 + r.int(14))
      for (const caller of nodes) for (const target of nodes) for (const all of [false, true]) checkPair(nodes, caller, target, all, `seed ${seed}`, reached)
    }
    // Every side of the law was reached: a law no case meets, or every case does, proves little.
    expect([...reached.keys()].toSorted()).toEqual(["child-in", "child-out", "root-all", "root-family", "root-other", "root-project"])
    for (const count of reached.values()) expect(count).toBeGreaterThan(50)
  })

  test("a refusal tells a child to ask its orchestrator, and a root how to read another project", () => {
    const root = { id: "ses_root", parentID: Option.none(), projectID: "p" }
    const child = { id: "ses_child", parentID: Option.some("ses_root"), projectID: "p" }
    const sibling = { id: "ses_sibling", parentID: Option.some("ses_root"), projectID: "p" }
    const other = { id: "ses_other", parentID: Option.none(), projectID: "q" }
    const refused = Recall.access(child, [sibling, root], false)
    expect(Recall.Grant.$is("Refused")(refused) && refused.reason).toContain("orchestrator")
    const elsewhere = Recall.access(root, [other], false)
    expect(Recall.Grant.$is("Refused")(elsewhere) && elsewhere.reason).toContain('in: "all"')
  })

  test("a search defaults to the caller's own session for a child and its project for a root; a child asking wider is refused", () => {
    const root = { id: "ses_root", parentID: Option.none(), projectID: "p" }
    const child = { id: "ses_child", parentID: Option.some("ses_root"), projectID: "p" }
    expect(Recall.searchPlan(child, Option.none())).toEqual(Recall.Plan.Session({ sessionID: "ses_child" }))
    expect(Recall.searchPlan(root, Option.none())).toEqual(Recall.Plan.Project({ familyOnly: false }))
    expect(Recall.searchPlan(child, Option.some("family"))).toEqual(Recall.Plan.Project({ familyOnly: true }))
    for (const wider of ["project", "all", "everything"]) expect(Recall.Plan.$is("Refused")(Recall.searchPlan(child, Option.some(wider)))).toBe(true)
    expect(Recall.searchPlan(root, Option.some("all"))).toEqual(Recall.Plan.All())
    expect(Recall.searchPlan(child, Option.some("ses_abc"))).toEqual(Recall.Plan.Session({ sessionID: "ses_abc" }))
  })
})

/** A secret of each known shape: its text, and the part that must not leave. */
const secrets: Arr.NonEmptyReadonlyArray<(r: Random) => { readonly text: string; readonly secret: string }> = [
  (r) => same(`sk-${body(r, 32)}`),
  (r) => same(`sk_live_${body(r, 24)}`),
  (r) => same(`ghp_${body(r, 36)}`),
  (r) => same(`github_pat_${body(r, 40)}`),
  (r) => same(`xoxb-${body(r, 24)}`),
  (r) => same(`AKIA${body(r, 16, UPPER)}`),
  (r) => same(`AIza${body(r, 35)}`),
  (r) => same(`glpat-${body(r, 24)}`),
  (r) => same(`eyJ${body(r, 20)}.${body(r, 20)}.${body(r, 20)}`),
  (r) => secretIn(`Bearer `, body(r, 30)),
  (r) => secretIn(`-----BEGIN OPENSSH PRIVATE KEY-----\n`, `${body(r, 40)}\n-----END OPENSSH PRIVATE KEY-----`),
  (r) => secretIn(`curl -H "Authorization: Basic `, body(r, 16)),
  (r) => secretIn(`Cookie: sid=`, body(r, 16)),
  (r) => secretIn(`then export GH_TOKEN=`, body(r, 16)),
  (r) => secretIn(`\nDB_PASSWORD=`, body(r, 12)),
  (r) => secretIn(`\nOPENAI_API_KEY="`, body(r, 20)),
  (r) => same(body(r, 40)),
]
const same = (text: string) => ({ text, secret: text })
const secretIn = (prefix: string, secret: string) => ({ text: `${prefix}${secret}`, secret })

/** Every 8-character piece of a secret's random part: none may be in an answer. */
const pieces = (secret: string) => {
  const runs = secret.match(/[A-Za-z0-9]{8,}/g) ?? []
  return runs.filter((run) => !/^(?:BEGIN|END|OPENSSH|PRIVATE)$/.test(run)).flatMap((run) => Array.from({ length: run.length - 7 }, (_, i) => run.slice(i, i + 8)))
}

const words = (r: Random, n: number) => Array.from({ length: n }, () => r.pick(["the", "build", "ran", "green", "on", "main", "fix", "it", "kernel", "shell"])).join(" ")

/** A text holding `secret` among words, sometimes cut inside it as the fork cuts a long summary. */
const holding = (r: Random, text: string, cut: boolean) => {
  const whole = `${words(r, 1 + r.int(6))} ${text} ${words(r, r.int(6))}`
  if (!cut) return whole
  const at = whole.indexOf(text) + text.length - 1 - r.int(Math.min(10, text.length - 1))
  return `${whole.slice(0, Math.max(at, whole.indexOf(text) + 8))}… [${r.int(500)} more chars]`
}

const HOST = "mac"

/** A fork read holding the text in one of six places: a turn's text, a call summary, a call's input, output or error, a shell turn. */
const readHolding = (r: Random, text: string, cut: boolean): Recall.ForkRead => {
  const where = r.int(6)
  const at = (place: number, otherwise: string) => Bool.match(where === place, { onTrue: () => holding(r, text, cut), onFalse: () => otherwise })
  const call: Recall.ForkCall = { name: "kernel", status: "completed", input: at(2, "{}"), output: at(3, "ok"), error: at(4, "none") }
  const message: Recall.ForkMessage = Bool.match(where === 5, {
    onTrue: () => ({ messageID: "msg_1", type: "shell", time: "t", text: `$ cat notes.txt\n${holding(r, text, cut)}` }),
    onFalse: () => ({ messageID: "msg_1", type: "assistant", time: "t", text: at(0, "words"), calls: Bool.match(where === 1, { onTrue: () => [`shell(${holding(r, text, cut)})`], onFalse: () => [call] }) }),
  })
  return { session: { sessionID: "ses_a", title: "t", directory: "/w", created: "c", updated: "u" }, messages: [message] }
}

/** A hit's turn holding `text` after the word the search asks for. */
const turnHolding = (text: string): Recall.TurnOf => (sessionID, messageID) => Option.some(Recall.hitTurn({ messageID, type: "user", time: "t", text: `needle ${text}` }, `${HOST}:${sessionID}/${messageID}`, true))

const searchHolding = (r: Random, text: string, cut: boolean): Recall.ForkSearch => ({
  results: [{ sessionID: "ses_a", title: Bool.match(r.next() < 0.3, { onTrue: () => holding(r, text, cut), onFalse: () => "t" }), directory: "/w", created: "c", updated: "u", matches: [{ messageID: "msg_1", type: "user", time: "t", snippet: holding(r, text, cut) }] }],
  sessions: [{ sessionID: "ses_b", title: holding(r, text, false), directory: "/w", created: "c", updated: "u" }],
})

describe("masking and the cap", () => {
  test("law (b): a text holding any generated known-shape secret never leaves either tool unmasked", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = random(seed)
      const make = r.pick(secrets)
      const { text, secret } = make(r)
      const cut = r.next() < 0.3
      const read = Recall.readJson(Recall.readView(readHolding(r, text, cut), { host: HOST, own: true, direction: "around", note: Option.none() }))
      const search = Recall.searchJson(Recall.searchView(searchHolding(r, text, cut), { host: HOST, keep: () => true, offset: 0, note: Option.none(), query: "needle", turnOf: Option.some(turnHolding(holding(r, text, cut))) }))
      for (const piece of pieces(secret)) {
        expect(read.includes(piece), `seed ${seed}: ${text} left a read as ${read}`).toBe(false)
        expect(search.includes(piece), `seed ${seed}: ${text} left a search as ${search}`).toBe(false)
      }
    }
  })

  test("law (b): no answer passes the cap, and a read cut short names where to read on", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = random(seed)
      const count = 1 + r.int(40)
      const messages: ReadonlyArray<Recall.ForkMessage> = Array.from({ length: count }, (_, i) => ({
        messageID: `msg_${String(i).padStart(4, "0")}`,
        type: r.pick(["user", "assistant", "system", "compaction"]),
        time: "t",
        text: words(r, r.int(1500)),
        calls: Arr.filter([[{ name: "kernel", status: "completed", input: words(r, r.int(800)), output: words(r, r.int(12000)) }, `shell(${words(r, 20)})`]], () => r.next() < 0.5).at(0),
      }))
      const direction = r.pick(["around", "before", "after"] as const)
      const read = Recall.readView({ session: { sessionID: "ses_a", title: "t", directory: "/w", created: "c", updated: "u" }, messages }, { host: HOST, own: r.next() < 0.5, direction, note: Option.none() })
      expect(Recall.bytesOfRead(read)).toBeLessThanOrEqual(Recall.CAP_BYTES)
      for (const turn of read.messages) expect(turn.ref).toBe(`${HOST}:ses_a/${turn.messageID}`)
      if (read.messages.length > 0 && read.messages.length < messages.length && read.note?.includes("left out")) {
        if (direction === "after") expect(read.newer).toBe(read.messages.at(-1)?.messageID)
        else expect(read.older).toBe(read.messages[0]?.messageID)
      }
      const results = Array.from({ length: 1 + r.int(20) }, (_, i) => ({
        sessionID: `ses_${i}`, title: words(r, r.int(600)), directory: "/w", created: "c", updated: "u",
        matches: Array.from({ length: 3 }, (_, j) => ({ messageID: `msg_${j}`, type: "user", time: "t", snippet: words(r, r.int(600)) })),
      }))
      const search = Recall.searchView({ results }, { host: HOST, keep: () => true, offset: 0, note: Option.none(), query: "needle", turnOf: Option.some(turnHolding(words(r, r.int(600)))) })
      expect(Recall.bytesOfSearch(search)).toBeLessThanOrEqual(Recall.CAP_BYTES)
      for (const result of search.results ?? []) for (const hit of result.matches) expect(hit.ref).toBe(`${HOST}:${result.sessionID}/${hit.messageID}`)
    }
  })

  test("another session's system messages never show; an auth or pool call and a read of a .env file show no output", () => {
    const fork: Recall.ForkRead = {
      session: { sessionID: "ses_a", title: "t", directory: "/w", created: "c", updated: "u" },
      messages: [
        { messageID: "msg_1", type: "system", time: "t", text: "the system prompt" },
        { messageID: "msg_2", type: "assistant", time: "t", calls: [
          { name: "pool_push", status: "completed", input: "{}", output: "a login" },
          { name: "kernel", status: "completed", input: "await tools.read({ path: '.env' })", output: "PLAIN=visible" },
          "anthropic-auth_login({})",
          "kernel(cat ~/.local/share/opencode/auth.json)",
        ] },
        { messageID: "msg_3", type: "shell", time: "t", text: "$ cat .env.local\nNAME=value" },
      ],
    }
    const other = Recall.readView(fork, { host: HOST, own: false, direction: "around", note: Option.none() })
    expect(other.messages.map((turn) => turn.type)).toEqual(["assistant", "shell"])
    const shown = Recall.readJson(other)
    for (const hidden of ["a login", "visible", "NAME=value", "auth.json)"]) expect(shown.includes(hidden)).toBe(false)
    expect(shown).toContain("[withheld:")
    const own = Recall.readView(fork, { host: HOST, own: true, direction: "around", note: Option.none() })
    expect(own.messages.map((turn) => turn.type)).toEqual(["system", "assistant", "shell"])
  })

  test("a search while the index is still being built says so, once the fork reports it", () => {
    const building = Recall.searchView({ index: { status: "building", processed: 10, total: 40 }, results: [] }, { host: HOST, keep: () => true, offset: 0, note: Option.none(), query: "", turnOf: Option.none() })
    expect(building.note).toContain("10 of 40")
    expect(Recall.searchView({ index: { status: "done", processed: 40, total: 40 }, results: [] }, { host: HOST, keep: () => true, offset: 0, note: Option.none(), query: "", turnOf: Option.none() }).note).toBeUndefined()
  })

  test("a root's search reaches subagent sessions, its own among them, by default; a list leaves them out unless asked", () => {
    const root: Recall.SessionNode = { id: "ses_root", parentID: Option.none(), projectID: "p" }
    const plan = Recall.searchPlan(root, Option.none())
    expect(Recall.forkSearchInput(plan, { query: "word" }, "ses_root").subagents).toBe(true)
    expect(Recall.forkSearchInput(plan, { query: "word", subagents: false }, "ses_root").subagents).toBe(false)
    expect(Recall.forkSearchInput(plan, {}, "ses_root").subagents).toBe(false)
    expect(Recall.forkSearchInput(plan, { subagents: true }, "ses_root").subagents).toBe(true)
  })

  test("a reference names its host, session and turn, and parses back", () => {
    const ref = Recall.refOf("mac", "ses_abc", Option.some("msg_def"))
    expect(ref).toBe("mac:ses_abc/msg_def")
    expect(Recall.parseRef(ref)).toEqual(Option.some({ host: "mac", sessionID: "ses_abc", messageID: Option.some("msg_def") }))
    expect(Recall.parseRef("ses_abc")).toEqual(Option.none())
  })

  test("a note's range reads from its first turn to its last; on another host it says where, never an empty read", () => {
    const range = Recall.rangeRefOf("mac", "ses_abc", "msg_1", "msg_4")
    expect(range).toBe("mac:ses_abc/msg_1..msg_4")
    expect(Recall.readTarget("ses_me", "mac", { ref: range })).toEqual(Recall.Target.Target({ sessionID: "ses_abc", messageID: Option.some("msg_1"), bare: false, until: Option.some("msg_4") }))
    expect(Recall.readTarget("ses_me", "mac", { ref: "hel:ses_abc/msg_1..msg_4" })).toEqual(Recall.Target.Refused({ reason: "The turns this note was drawn from are on another host: hel." }))
    // One turn's reference still reads around it.
    expect(Recall.readTarget("ses_me", "mac", { ref: "mac:ses_abc/msg_1" })).toEqual(Recall.Target.Target({ sessionID: "ses_abc", messageID: Option.some("msg_1"), bare: false, until: Option.none() }))
    const session = { sessionID: "ses_abc", title: "t", directory: "/w", created: "c", updated: "u" }
    const turn = (id: string) => ({ messageID: id, type: "assistant", time: "t" })
    const head: Recall.ForkRead = { session, messages: [turn("msg_1")] }
    const after: Recall.ForkRead = { session, newer: "msg_6", messages: [turn("msg_2"), turn("msg_4"), turn("msg_5"), turn("msg_6")] }
    expect(Recall.rangeRead(head, after, "msg_4").messages.map((message) => message.messageID)).toEqual(["msg_1", "msg_2", "msg_4"])
    expect(Recall.rangeRead(head, after, "msg_4").newer).toBeUndefined()
    expect(Recall.rangeRead(head, after, "msg_1").messages.map((message) => message.messageID)).toEqual(["msg_1"])
    // Cut short by the limit: the newer cursor reads on.
    expect(Recall.rangeRead(head, after, "msg_9").newer).toBe("msg_6")
  })

  test("a bare read anchors on the newest checkpoint of the page", () => {
    const page: Recall.ForkRead = {
      session: { sessionID: "ses_a", title: "t", directory: "/w", created: "c", updated: "u" },
      messages: [
        { messageID: "msg_1", type: "compaction", time: "t", text: "old" },
        { messageID: "msg_2", type: "user", time: "t" },
        { messageID: "msg_3", type: "compaction", time: "t", text: "new" },
        { messageID: "msg_4", type: "user", time: "t" },
      ],
    }
    expect(Recall.checkpointOf(page)).toEqual(Option.some("msg_3"))
  })
})
