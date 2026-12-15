/**
 * The scripted model for the memory test: an OpenAI-compatible chat endpoint
 * on a loopback port that answers by the conversation it is sent, and keeps
 * the system prompt of every request (titles aside) by its task. Each next call
 * comes once the last one's result is back.
 *
 * - `memory save`: saves a global note, saves a near repeat of it, searches.
 * - `memory recall`: saves a project note mid-session, then answers.
 * - `memory again`: answers at once.
 * - `memory strings`: sends an id, a limit and tags as strings (`"1"`, `"5"`,
 *   `'["deploy"]'`), saves, corrects, searches and forgets; then forgets `"one"`.
 * - `memory cite`: saves a note, then reads back the turn the note cites:
 *   sessions_read with the ref the memory file keeps on the newest note.
 * - `memory range`: saves a note, searches it, reads the turns it was drawn
 *   from (sessions_read of the range the memory file keeps on it), then a
 *   range on another host and one of a session this host does not have.
 *
 * @module
 */

import { Database } from "bun:sqlite"
import { Option, Schema } from "effect"

export const SAVE_TASK = "memory save"
export const RECALL_TASK = "memory recall"
export const AGAIN_TASK = "memory again"
export const STRINGS_TASK = "memory strings"
export const CITE_TASK = "memory cite"
export const RANGE_TASK = "memory range"
/** A range on another host, and one of a session the host does not have. */
export const ELSEWHERE = "hel:ses_elsewhere/msg_a..msg_b"
export const GONE = "memtest:ses_gone/msg_a..msg_b"
/** A range a save names, and the note it is named on. */
export const NAMED = "memtest:ses_named/msg_c..msg_d"
export const NAMED_TEXT = "Owner rule: a land waits for the verifier"
export const DONE = "sim: memory done"

export const FACT = "The user prefers bun over npm"
export const REPEAT = "The user prefers bun over npm for scripts"
export const LATE = "Run the gate before every push"
export const DEPLOY = "Deploys need a changeset"
export const DEPLOY_FIXED = "Deploys need a changeset and a green gate"
export const CITED = "Owner rule: commit by exact path"
export const RANGED = "Owner rule: push nothing from a unit"

interface ChatMessage {
  readonly role: string
  readonly content?: unknown
}

interface ChatRequest {
  readonly model?: string
  readonly messages?: ReadonlyArray<ChatMessage>
}

export type Reply =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tool"; readonly name: string; readonly input: Record<string, unknown> }

const text = (content: unknown): string => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part: unknown) => (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : ""))
    .join("")
}

/** Each task's tool calls, in order; the model answers `DONE` after the last one's result (cmd/memory/memory.sim.test.ts reads them too). */
export const SCRIPTS: Readonly<Record<string, ReadonlyArray<Reply>>> = {
  [SAVE_TASK]: [
    { kind: "tool", name: "memory_save", input: { text: FACT, scope: "global", tags: ["bun"] } },
    { kind: "tool", name: "memory_save", input: { text: REPEAT, scope: "global" } },
    { kind: "tool", name: "memory_search", input: { query: "bun npm" } },
  ],
  [RECALL_TASK]: [{ kind: "tool", name: "memory_save", input: { text: LATE } }],
  [AGAIN_TASK]: [],
  // Numbers and lists sent as strings, as models do: a JSON-array string for tags, a numeric string for an id or a limit.
  [STRINGS_TASK]: [
    { kind: "tool", name: "memory_save", input: { text: DEPLOY, tags: '["deploy"]' } },
    { kind: "tool", name: "memory_save", input: { id: "1", text: DEPLOY_FIXED, tags: '["deploy","release"]' } },
    { kind: "tool", name: "memory_search", input: { query: "changeset", limit: "5" } },
    { kind: "tool", name: "memory_forget", input: { id: "1" } },
    { kind: "tool", name: "memory_forget", input: { id: "one" } },
  ],
  // The save; its read back (sessions_read of the note's ref) comes from the memory file, by `serve`'s `db`.
  [CITE_TASK]: [{ kind: "tool", name: "memory_save", input: { text: CITED } }],
  // The save and its search; the read of its range comes from the memory file, by `serve`'s `db`, then the two that cannot be read.
  [RANGE_TASK]: [
    { kind: "tool", name: "memory_save", input: { text: RANGED } },
    { kind: "tool", name: "memory_search", input: { query: "push unit" } },
  ],
}

/** The read calls `memory range` makes after its save and search: the newest note's range, then the two that cannot be read. */
const rangeReads = (db: string): ReadonlyArray<Reply> => [
  { kind: "tool", name: "sessions_read", input: { ref: newestRange(db) } },
  { kind: "tool", name: "sessions_read", input: { ref: ELSEWHERE } },
  { kind: "tool", name: "sessions_read", input: { ref: GONE } },
  // A range named on a save, written in the note's text as a search prints it: the save takes it out of the text.
  { kind: "tool", name: "memory_save", input: { text: `${NAMED_TEXT} [${NAMED}]` } },
]

/** The first range the memory file keeps on its newest note; empty for none. */
export const newestRange = (db: string): string => {
  const file = new Database(db, { readonly: true })
  const kept = file.query<{ ranges: string }, []>("SELECT ranges FROM notes ORDER BY id DESC LIMIT 1").all().map((row) => row.ranges)
  file.close()
  return Option.getOrElse(Option.flatMap(decodeRanges(kept.join("")), (ranges) => Option.fromUndefinedOr(ranges[0])), () => "")
}

const decodeRanges = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** The ref the memory file keeps on its newest note; empty for none. */
const newestRef = (db: string): string => {
  const file = new Database(db, { readonly: true })
  const refs = file.query<{ ref: string }, []>("SELECT ref FROM notes ORDER BY id DESC LIMIT 1").all().map((row) => row.ref)
  file.close()
  return refs.join("")
}

const events = (answer: Reply, model: string, id: string): string => {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id,
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const list: unknown[] = [chunk({ role: "assistant", content: "" }, null)]
  if (answer.kind === "text") list.push(chunk({ content: answer.text }, null), chunk({}, "stop"))
  else
    list.push(
      chunk({ tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: answer.name, arguments: JSON.stringify(answer.input) } }] }, null),
      chunk({}, "tool_calls"),
    )
  list.push({ id, object: "chat.completion.chunk", created: 0, model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })
  return [...list.map((event) => `data: ${JSON.stringify(event)}\n\n`), "data: [DONE]\n\n"].join("")
}

/** Serves the scripted model; `systems` holds each task's system prompts, one per request, in order. `db`: the memory file `memory cite` reads its ref from. */
export const serve = (db = "") => {
  const systems: Record<string, Array<string>> = {}
  let served = 0
  const reply = (request: ChatRequest): Reply => {
    const messages = request.messages ?? []
    const system = messages
      .filter((message) => message.role === "system")
      .map((message) => text(message.content))
      .join("\n")
    if (system.includes("You name conversations")) return { kind: "text", text: "Memory run" }
    const task = text(messages.find((message) => message.role === "user")?.content).trim()
    const name = Object.keys(SCRIPTS).find((key) => task.endsWith(key))
    if (name === undefined) return { kind: "text", text: "sim: nothing to do" }
    ;(systems[name] ??= []).push(system)
    const results = messages.filter((message) => message.role === "tool").length
    if (name === CITE_TASK && results === 1 && db !== "") return { kind: "tool", name: "sessions_read", input: { ref: newestRef(db) } }
    if (name === RANGE_TASK && results >= 2 && db !== "") return rangeReads(db)[results - 2] ?? { kind: "text", text: DONE }
    return SCRIPTS[name]![results] ?? { kind: "text", text: DONE }
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const body = (await request.json()) as ChatRequest
      served += 1
      return new Response(events(reply(body), body.model ?? "sim", `sim${served}`), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      })
    },
  })
  return { server, systems }
}
