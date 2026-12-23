// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A subagent asks its orchestrator, not the owner: a model-based test on the
// simulated host at 20 seeds. One directory holds a root R and a tree of
// subagents under it, up to 8 deep: R's subagent C and C's subagent G, then
// the seed's (each under any session above 8 deep); the seed chooses up to 40
// commands: a session asks (R with
// `ask_user_async`, a subagent with `ask_orchestrator` in a turn of its own,
// whose call blocks until the question ends; a blocked session asks nothing
// more), the session a question is put to answers it (`answer_subagent`, in
// its own words or accepting the assumption), another session tries to, R
// withdraws, a session between R and an asker is archived (its run over), the owner answers over the RPC, a session calls the tool that is
// not its own, the plugin reloads, time passes.
//
// The reference model is one map: each question's ref (`<session>:<id>`), the
// session it is put to (none: the owner) and whether it is open. After every
// command the plugin must agree with it:
// - the RPC's `open` lists as `questions` exactly the open questions put to
//   the owner (only R's own), and as `held` exactly the open ones put to a
//   session, each naming it (`to`): a subagent's question is never the owner's;
// - each session holds exactly one question letter per question put to it
//   (every subagent's goes to R, the root of its tree, at any depth, never to
//   a parent between, archived or not), and each woke it, naming its asker as
//   `childID` (the host drops that child's held "still waiting" notice on it);
// - each letter names where its asker stands: its depth and the chain of
//   sessions from R to it, as the tree has them, and its line names each;
// - each answered question of R has exactly one answer letter in R, and each
//   of C's and G's is the result of its blocked call (no letter), with the
//   answer given and whether it differs from the assumption;
// - a call by a session a question is not put to, and a call of the other
//   session kind's tool, is refused and changes nothing.
// The first commands walk the escalation by hand: G asks R (skipping C), C
// asks R, R asks the owner, the owner answers R, R answers C and G.
//
// A second test: a directory loaded with `subagents: "owner"` keeps today's
// rule (a subagent's `ask_user_async` question is the owner's, no letter).
import { Array as Arr, Effect, Option, Schema } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import * as Plugins from "../../sim/plugins.ts"
import { below, generator, plain } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/questions/questions-routing.sim.test.ts")

/** The principles, as both nudges name them (asking.ts `PRINCIPLES_NAMED`). */
const PRINCIPLES_NAMED = "the principles (the principles tool: list, search, get)"
const DIRECTORY = "/scratch/routing"
const STRAIGHT = "/scratch/straight"
const MAX_ASKS = 6
const SETTLE_MS = 5_000

type Command =
  | { readonly type: "ask"; readonly session: number }
  | { readonly type: "answer"; readonly pick: number; readonly same: boolean }
  | { readonly type: "stranger"; readonly pick: number }
  | { readonly type: "withdraw"; readonly pick: number }
  | { readonly type: "owner"; readonly pick: number }
  | { readonly type: "wrong-tool"; readonly session: number }
  | { readonly type: "archive"; readonly pick: number }
  | { readonly type: "restart" }
  | { readonly type: "advance"; readonly ms: number }

const commandOf = (pick: number, random: ReturnType<typeof generator>): Command => {
  if (pick < 7) return { type: "ask", session: below(random, 64) }
  if (pick < 11) return { type: "answer", pick: below(random, 8), same: below(random, 2) === 0 }
  if (pick < 13) return { type: "stranger", pick: below(random, 8) }
  if (pick < 15) return { type: "withdraw", pick: below(random, 8) }
  if (pick < 17) return { type: "owner", pick: below(random, 8) }
  if (pick < 18) return { type: "wrong-tool", session: below(random, 64) }
  if (pick < 19 && below(random, 2) === 0) return { type: "restart" }
  if (pick < 19) return { type: "archive", pick: below(random, 64) }
  return { type: "advance", ms: below(random, 30_000) }
}

/** The escalation by hand (G, C, R ask in turn; the owner, R, C answer in turn), then the seed's commands. */
const commandsOf = (seed: number): ReadonlyArray<Command> => {
  const random = generator(`questions-routing:${seed}`)
  const first: ReadonlyArray<Command> = [
    { type: "ask", session: 2 },
    { type: "ask", session: 1 },
    { type: "ask", session: 0 },
    { type: "owner", pick: 2 },
    { type: "answer", pick: 1, same: false },
    { type: "answer", pick: 0, same: true },
  ]
  // Then the deepest session asks, a session between it and R is archived, and R answers it all the same.
  const parents = treeOf(seed)
  const depthOf = (session: number): number =>
    Option.match(Option.liftPredicate(session, (at) => at > 0), { onNone: () => 0, onSome: (at) => 1 + depthOf(parents[at] ?? 0) })
  // The first of the deepest.
  const deepest = [...parents.keys()].toSorted((one, other) => depthOf(other) - depthOf(one) || one - other)[0] ?? 2
  const deep: ReadonlyArray<Command> = [
    { type: "ask", session: deepest },
    { type: "archive", pick: 0 },
    { type: "answer", pick: 0, same: false },
  ]
  return [...first, ...deep, ...Array.from({ length: 4 + below(random, 31) }, () => commandOf(below(random, 20), random))]
}

/** The deepest a subagent sits: R's own child is 1. */
const MAX_TREE_DEPTH = 8

/** The seed's tree under R: C under R, G under C, then 1 to 7 more, each under any session above the deepest. */
const treeOf = (seed: number): ReadonlyArray<number> => {
  const random = generator(`questions-routing-tree:${seed}`)
  const parents = [-1, 0, 1]
  const depth = [0, 1, 2]
  for (let index = 0; index < 1 + below(random, 7); index++) {
    const above = [...depth.keys()].filter((session) => (depth[session] ?? 0) < MAX_TREE_DEPTH)
    // Lean on the deepest, so chains grow long.
    const parent = Option.getOrElse(
      Option.map(Option.liftPredicate(below(random, 2), (flip) => flip === 0), () => depth.indexOf(Math.max(...depth.filter((at) => at < MAX_TREE_DEPTH)))),
      () => above[below(random, above.length)] ?? 0,
    )
    parents.push(parent)
    depth.push((depth[parent] ?? 0) + 1)
  }
  return parents
}

/** A question as the model keeps it. */
interface Entry {
  readonly ref: string
  readonly sessionID: string
  readonly id: string
  /** The session it is put to; none for the owner. */
  readonly to: Option.Option<string>
  open: boolean
  answer?: string
}

interface State {
  /** R, C, G. */
  readonly sessions: ReadonlyArray<string>
  readonly parent: ReadonlyMap<string, string>
  readonly entries: Array<Entry>
  readonly asks: Map<string, number>
  /** Sessions archived: they ask no more; a question put to R from below one is not lost. */
  readonly archived: Set<string>
  readonly heard: Heard
}

/** The session's chain from R to it, R first. */
const chainOf = (state: State, sessionID: string): ReadonlyArray<string> =>
  Option.match(Option.fromNullishOr(state.parent.get(sessionID)), { onNone: () => [sessionID], onSome: (parent) => [...chainOf(state, parent), sessionID] })

const ASSUME = "yes"
const ASK_OWNER = "ask_user_async"
const ASK_PARENT = "ask_orchestrator"
const toolOf = (state: State, sessionID: string) =>
  Option.match(Option.fromNullishOr(state.parent.get(sessionID)), { onNone: () => ASK_OWNER, onSome: () => ASK_PARENT })
/** The ask tool a session must not call. */
const wrongOf = (state: State, sessionID: string) =>
  Option.match(Option.fromNullishOr(state.parent.get(sessionID)), { onNone: () => ASK_PARENT, onSome: () => ASK_OWNER })
const openOf = (state: State) => state.entries.filter((entry) => entry.open)
const heldOf = (state: State) => openOf(state).filter((entry) => Option.isSome(entry.to))
const pickOf = <A,>(items: ReadonlyArray<A>, pick: number): Option.Option<A> =>
  Arr.match(items, { onEmpty: () => Option.none(), onNonEmpty: (all) => Arr.get(all, pick % all.length) })
const toOf = (entry: Entry) => Option.getOrElse(entry.to, () => "")
/** An answer given by the session a question is put to: accepting the assumption, or a different one naming it. */
const replyOf = (same: boolean, entry: Entry) => {
  if (same) return "accept"
  return `no, says ${toOf(entry)}`
}

/** The prompt that makes a subagent's model ask `question` (the script's rule). */
const ASK_NOW = "ASK_NOW: "

/** The model: a prompt to ask is answered by an ask_orchestrator call of its question, once; anything else by a line. */
const script = (request: World.Request) => {
  const at = request.text.lastIndexOf(ASK_NOW)
  const rest = request.text.slice(at)
  if (at < 0 || rest.includes("assistant call")) return World.say(`turn of ${request.sessionID}`)
  const question = (rest.slice(ASK_NOW.length).split("\n")[0] ?? "").trim()
  return World.call(`call_ask_${question.replace(/\W/g, "")}`, ASK_PARENT, { questions: [{ question, assume: ASSUME }] })
}

/** Whether the session waits in a blocked ask: it has an open question put to a session. */
const blockedOf = (state: State, sessionID: string) => heldOf(state).some((entry) => entry.sessionID === sessionID)
const howOf = (matches: boolean) => {
  if (matches) return "as assumed"
  return "differs"
}

const ask = (world: World.World, state: State, session: number, receipts: Array<string>) =>
  Effect.gen(function* () {
    const sessionID = state.sessions[session % state.sessions.length] ?? ""
    const asks = state.asks.get(sessionID) ?? 0
    if (asks >= MAX_ASKS || blockedOf(state, sessionID) || state.archived.has(sessionID)) return
    state.asks.set(sessionID, asks + 1)
    const question = `Question ${asks + 1} of ${sessionID}?`
    const parent = Option.fromNullishOr(state.parent.get(sessionID))
    if (Option.isSome(parent)) {
      // A subagent asks in a turn; its call blocks, so the question shows as held, its ref the plugin's.
      yield* world.prompt(sessionID, `${ASK_NOW}${question}`)
      yield* world.advance(SETTLE_MS)
      const open = Schema.decodeUnknownSync(Open)(yield* world.rpc(QUESTIONS.id, "open", { sessionIDs: [sessionID] }))
      const fresh = (open.held ?? []).filter((row) => row.sessionID === sessionID && !state.entries.some((entry) => entry.ref === `${sessionID}:${row.id}`))
      if (fresh.length !== 1) return void receipts.push(`refused: ${ASK_PARENT} in ${sessionID} opened ${fresh.length} questions`)
      // Put to the root of its tree, however deep it is: never to its parent.
      return void state.entries.push({ ref: `${sessionID}:${fresh[0]?.id}`, sessionID, id: fresh[0]?.id ?? "", to: Option.some(chainOf(state, sessionID)[0] ?? ""), open: true })
    }
    const answer = yield* world.tool(sessionID, ASK_OWNER, { questions: [{ question, options: [{ label: "yes" }, { label: "no" }], assume: ASSUME }] })
    if (answer.error) return void receipts.push(`refused: ${ASK_OWNER} in ${sessionID}: ${answer.output}`)
    receipts.push(answer.output)
    for (const match of answer.output.matchAll(/^- (q\d+):/gm)) state.entries.push({ ref: `${sessionID}:${match[1]}`, sessionID, id: match[1] ?? "", to: Option.none(), open: true })
  })

const answerHeld = (world: World.World, entry: Entry, same: boolean, receipts: Array<string>) =>
  Effect.gen(function* () {
    const text = replyOf(same, entry)
    const answer = yield* world.tool(toOf(entry), "answer_subagent", { answers: [{ id: entry.ref, text }] })
    if (answer.error) return void receipts.push(`refused: answer_subagent of ${entry.ref} by ${toOf(entry)}: ${answer.output}`)
    entry.open = false
    entry.answer = Option.getOrElse(Option.liftPredicate(ASSUME, () => same), () => text)
  })

const stranger = (world: World.World, state: State, entry: Entry, receipts: Array<string>) =>
  Effect.gen(function* () {
    const other = state.sessions.find((sessionID) => sessionID !== toOf(entry)) ?? ""
    const answer = yield* world.tool(other, "answer_subagent", { answers: [{ id: entry.ref, text: "not mine to answer" }] })
    if (!answer.error) receipts.push(`not refused: answer_subagent of ${entry.ref} by ${other}, put to ${toOf(entry)}`)
  })

/** The asker withdraws: only R can, a subagent being blocked while its question is open. */
const withdraw = (world: World.World, state: State, entry: Entry, receipts: Array<string>) =>
  Effect.gen(function* () {
    if (Option.isSome(entry.to)) return
    const answer = yield* world.tool(entry.sessionID, toolOf(state, entry.sessionID), { withdraw: [entry.id] })
    if (answer.error) return void receipts.push(`refused: withdraw of ${entry.ref}: ${answer.output}`)
    entry.open = false
  })

/**
 * A session between R and an asker is archived (its run is over), when one is: never R, and never one blocked in its
 * own ask. Questions put to R from below it stay R's, open and answerable; it asks no more.
 */
const archive = (world: World.World, state: State, pick: number) =>
  Effect.gen(function* () {
    const askers = new Set(heldOf(state).map((entry) => entry.sessionID))
    const between = state.sessions.filter(
      (sessionID) =>
        !state.archived.has(sessionID) &&
        !askers.has(sessionID) &&
        Option.isSome(Option.fromNullishOr(state.parent.get(sessionID))) &&
        [...askers].some((asker) => chainOf(state, asker).slice(1, -1).includes(sessionID)),
    )
    const chosen = pickOf(between, pick)
    if (Option.isNone(chosen)) return
    state.archived.add(chosen.value)
    yield* world.archive(chosen.value)
  })

const owner = (world: World.World, entry: Entry) =>
  Effect.gen(function* () {
    const text = `owner on ${entry.ref}`
    yield* world.rpc(QUESTIONS.id, "answer", { sessionID: entry.sessionID, answers: [{ id: entry.id, answer: text }] })
    entry.open = false
    entry.answer = text
  })

const wrongTool = (world: World.World, state: State, session: number, receipts: Array<string>) =>
  Effect.gen(function* () {
    const sessionID = state.sessions[session % state.sessions.length] ?? ""
    if (state.archived.has(sessionID)) return
    const wrong = wrongOf(state, sessionID)
    const answer = yield* world.tool(sessionID, wrong, { questions: [{ question: `Wrong tool in ${sessionID}?`, assume: ASSUME }] })
    if (!answer.error) receipts.push(`not refused: ${wrong} in ${sessionID}`)
  })

/** A command on the picked entry, when there is one to pick. */
const onPicked = (entries: ReadonlyArray<Entry>, pick: number, run: (entry: Entry) => Effect.Effect<void, unknown>) =>
  Option.match(pickOf(entries, pick), { onNone: () => Effect.void, onSome: run })

const apply = (world: World.World, state: State, command: Command, receipts: Array<string>) =>
  Effect.gen(function* () {
    world.record("command", command)
    switch (command.type) {
      case "ask":
        return yield* ask(world, state, command.session, receipts)
      case "answer":
        return yield* onPicked(heldOf(state), command.pick, (entry) => answerHeld(world, entry, command.same, receipts))
      case "stranger":
        return yield* onPicked(heldOf(state), command.pick, (entry) => stranger(world, state, entry, receipts))
      case "withdraw":
        return yield* onPicked(openOf(state), command.pick, (entry) => withdraw(world, state, entry, receipts))
      case "owner":
        return yield* onPicked(openOf(state), command.pick, (entry) => owner(world, entry))
      case "wrong-tool":
        return yield* wrongTool(world, state, command.session, receipts)
      case "archive":
        return yield* archive(world, state, command.pick)
      case "restart":
        return yield* world.restart
      case "advance":
        return yield* world.advance(command.ms)
    }
  })

const Open = Schema.Struct({
  questions: Schema.Array(Schema.Struct({ sessionID: Schema.String, id: Schema.String })),
  held: Schema.optional(Schema.Array(Schema.Struct({ sessionID: Schema.String, id: Schema.String, to: Schema.String }))),
})

/** A question letter: the questions one ask put to the session that holds it. */
const QuestionLetter = Schema.Struct({
  id: Schema.String,
  metadata: Schema.Struct({
    source: Schema.Literal("questions"),
    /** The asking child, as the host reads a child's news by it: its held "still waiting" notice drops on this letter. */
    childID: Schema.String,
    asked: Schema.Struct({
      sessionID: Schema.String,
      questions: Schema.Array(Schema.Struct({ ref: Schema.String, assume: Schema.String })),
      /** Where the asker stands (questions' ancestry.ts). */
      ancestry: Schema.Struct({ depth: Schema.Number, chain: Schema.Array(Schema.Struct({ sessionID: Schema.String, description: Schema.String })), line: Schema.String }),
    }),
  }),
})

/** An answer letter, as today's: not a notice. */
const AnswerLetter = Schema.Struct({
  metadata: Schema.Struct({
    source: Schema.Literal("questions"),
    notice: Schema.optional(Schema.Undefined),
    asked: Schema.optional(Schema.Undefined),
    answers: Schema.Array(Schema.Struct({ id: Schema.String, answer: Schema.String, matches: Schema.Boolean })),
  }),
})

/** A synthetic message the host took into a session's inbox: a session blocked in its own ask reads it only after. */
const Enqueued = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("session.inbox.enqueued"),
    data: Schema.Struct({ sessionID: Schema.String, inboxID: Schema.String, item: Schema.Struct({ payload: Schema.Struct({ metadata: Schema.Unknown }) }) }),
  }),
)

const Admitted = Schema.fromJsonString(Schema.Struct({ kind: Schema.Literal("admitted"), id: Schema.String, resume: Schema.Boolean }))

/** What the trace has said of the letters so far. It only grows, so each check reads the records since the last one. */
interface Heard {
  /** How many of the trace's records are read. */
  records: number
  /** The question letters put in each session's inbox, read or not yet (its own blocked ask holds them until it ends). */
  readonly letters: Map<string, Array<typeof QuestionLetter.Type>>
  /** The messages admitted to wake their session. */
  readonly woke: Set<string>
}

const hear = (world: World.World, heard: Heard) => {
  const records = world.traceFrom(heard.records)
  heard.records += records.length
  for (const text of records) {
    for (const entry of Option.toArray(Schema.decodeUnknownOption(Admitted)(text))) if (entry.resume) heard.woke.add(entry.id)
    for (const { data } of Option.toArray(Schema.decodeUnknownOption(Enqueued)(text)))
      for (const letter of Option.toArray(Schema.decodeUnknownOption(QuestionLetter)({ id: data.inboxID, metadata: data.item.payload.metadata })))
        heard.letters.set(data.sessionID, [...(heard.letters.get(data.sessionID) ?? []), letter])
  }
}

/** A value as JSON text. */
const jsonOf = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const read = <A,>(world: World.World, sessionID: string, schema: Schema.Decoder<A>) =>
  world.messages(sessionID).flatMap((message) => Option.toArray(Schema.decodeUnknownOption(schema)(plain(message))))

const sorted = (items: ReadonlyArray<string>) => items.toSorted()

/** Where one session's letters and the model disagree, in words. */
const brokenIn = (world: World.World, state: State, sessionID: string, differ: (what: string, got: ReadonlyArray<string>, want: ReadonlyArray<string>) => void, failures: Array<string>) => {
  const letters = state.heard.letters.get(sessionID) ?? []
  differ(`the question letters in ${sessionID}`, letters.flatMap((letter) => letter.metadata.asked.questions.map((question) => question.ref)), state.entries.filter((entry) => Option.contains(entry.to, sessionID)).map((entry) => entry.ref))
  for (const letter of letters) if (!state.heard.woke.has(letter.id)) failures.push(`the question letter ${letter.id} did not wake ${sessionID}`)
  for (const letter of letters)
    if (letter.metadata.childID !== letter.metadata.asked.sessionID) failures.push(`the question letter ${letter.id} names child ${letter.metadata.childID}, not its asker ${letter.metadata.asked.sessionID}`)
  for (const letter of letters) {
    const { ancestry, sessionID: asker } = letter.metadata.asked
    const chain = chainOf(state, asker)
    if (ancestry.depth !== chain.length - 1 || jsonOf(ancestry.chain.map((link) => link.sessionID)) !== jsonOf(chain))
      failures.push(`the question letter ${letter.id} says ${asker} stands at depth ${ancestry.depth} under [${ancestry.chain.map((link) => link.sessionID).join(" > ")}], the tree has ${chain.length - 1} under [${chain.join(" > ")}]`)
    if (!ancestry.line.startsWith(`depth ${chain.length - 1} · `)) failures.push(`the question letter ${letter.id} reads ${ancestry.line}`)
  }
  const answers = read(world, sessionID, AnswerLetter).flatMap((letter) => letter.metadata.answers)
  // A blocked ask's answer is its call's result.
  const results = world
    .messages(sessionID)
    .filter((message): message is Extract<World.Message, { readonly type: "tool" }> => message.type === "tool" && message.name === ASK_PARENT)
    .flatMap((message) => [...message.output.matchAll(/Answer to your question (q\d+):\nQ: .*\nYou proposed: .*\nA: (.*)\n(Your orchestrator accepted|This differs)/g)])
    .map((match) => `${match[1]} = ${match[2]} (${howOf(match[3] === "Your orchestrator accepted")})`)
  differ(
    `the answers ${sessionID} was given`,
    [...answers.map((answer) => `${answer.id} = ${answer.answer} (${howOf(answer.matches)})`), ...results],
    state.entries.flatMap((entry) =>
      Option.toArray(
        Option.flatMap(Option.liftPredicate(entry, (mine) => mine.sessionID === sessionID), (mine) =>
          Option.map(Option.fromNullishOr(mine.answer), (answer) => `${mine.id} = ${answer} (${howOf(answer === ASSUME)})`),
        ),
      ),
    ),
  )
}

/** Where the plugin and the model disagree, in words. */
const broken = (world: World.World, state: State) =>
  Effect.gen(function* () {
    const open = Schema.decodeUnknownSync(Open)(yield* world.rpc(QUESTIONS.id, "open", { sessionIDs: [...state.sessions] }))
    const failures: Array<string> = []
    const differ = (what: string, got: ReadonlyArray<string>, want: ReadonlyArray<string>) => {
      if (jsonOf(sorted(got)) !== jsonOf(sorted(want))) failures.push(`${what}: got [${sorted(got).join(", ")}], the model has [${sorted(want).join(", ")}]`)
    }
    differ("the owner's open questions", open.questions.map((question) => `${question.sessionID}:${question.id}`), openOf(state).filter((entry) => Option.isNone(entry.to)).map((entry) => entry.ref))
    differ("the questions held by a session", (open.held ?? []).map((question) => `${question.sessionID}:${question.id} -> ${question.to}`), heldOf(state).map((entry) => `${entry.ref} -> ${toOf(entry)}`))
    hear(world, state.heard)
    for (const sessionID of state.sessions) brokenIn(world, state, sessionID, differ, failures)
    return failures
  })

seeded("a subagent's question goes to the root of its tree at any depth, skipping its parents, never to the owner, naming where it stands; its answer comes back to it as the owner's would", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script })
    yield* world.load(Plugins.questions, { directory: DIRECTORY })
    yield* world.load(Plugins.orchestrate(), { directory: DIRECTORY })
    const root = yield* world.session(DIRECTORY)
    const child = yield* world.session(DIRECTORY, { parentID: root, title: "implementor auth r1" })
    const grandchild = yield* world.session(DIRECTORY, { parentID: child, title: "worker probe" })
    const sessions = [root, child, grandchild]
    const parent = new Map([[child, root], [grandchild, child]])
    for (const [index, above] of treeOf(seed).slice(3).entries()) {
      const under = sessions[above] ?? root
      const made = yield* world.session(DIRECTORY, { parentID: under, title: `worker link ${index}` })
      sessions.push(made)
      parent.set(made, under)
    }
    const state: State = { sessions, parent, entries: [], asks: new Map(), archived: new Set(), heard: { records: 0, letters: new Map(), woke: new Set() } }
    const receipts: Array<string> = []
    const failures: Array<string> = []
    for (const command of commandsOf(seed)) {
      yield* apply(world, state, command, receipts)
      yield* world.advance(SETTLE_MS)
      for (const what of yield* broken(world, state)) failures.push(`at ${world.elapsed()} ms, after ${command.type}: ${what}`)
    }
    expect(failures.slice(0, 5)).toEqual([])
    expect(receipts.filter((receipt) => /^(not )?refused:/.test(receipt))).toEqual([])
    // The escalation by hand reached its end: G's and C's questions answered by R, R's by the owner.
    expect(state.entries.slice(0, 3).map((entry) => entry.answer)).toEqual([ASSUME, `no, says ${root}`, `owner on ${root}:q1`])
    // The deepest asked R past every parent, one between was archived meanwhile, and R's answer reached it.
    expect([state.archived.size > 0, state.entries[3]?.to, state.entries[3]?.answer]).toEqual([true, Option.some(root), `no, says ${root}`])
    // Both nudges name the documents: the subagent's result and the letter its orchestrator reads.
    expect(jsonOf(world.messages(grandchild).map(plain))).toContain(PRINCIPLES_NAMED)
    expect(jsonOf(world.messages(child).map(plain))).toContain(PRINCIPLES_NAMED)
  }),
)

seeded("with subagents: \"owner\", a subagent's ask_user_async question is the owner's, as before, and no session gets a letter of it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = World.make({ seed, script: (request) => World.say(`turn of ${request.sessionID}`) })
    yield* world.load(Plugins.questions, { directory: STRAIGHT })
    yield* world.load(Plugins.orchestrate(), { directory: STRAIGHT, options: { subagents: "owner" } })
    const root = yield* world.session(STRAIGHT)
    const child = yield* world.session(STRAIGHT, { parentID: root, title: "worker" })
    const answer = yield* world.tool(child, "ask_user_async", { questions: [{ question: "Straight to the owner?", assume: ASSUME }] })
    expect(answer.error).toBeFalsy()
    yield* world.advance(SETTLE_MS)
    const open = Schema.decodeUnknownSync(Open)(yield* world.rpc(QUESTIONS.id, "open", { sessionIDs: [root, child] }))
    expect(open.questions.map((question) => `${question.sessionID}:${question.id}`)).toEqual([`${child}:q1`])
    expect(open.held ?? []).toEqual([])
    expect(read(world, root, QuestionLetter)).toEqual([])
  }),
)
