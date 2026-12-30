// Routing a boxed subagent's tools: every call that would touch the host runs through Boxes.tool in the subagent's own
// box, or is refused by name; none runs at home. The tool translations live in files.ts (read, write, edit, glob,
// grep) and runs.ts (shell and job); this file holds what they share: a call that waits while the box is not ready, the
// refusal the subagent reads, and the map of which tools are routed, which only talk to the home server, and which a
// boxed subagent is denied.
import { Data, Effect, Option, Predicate } from "effect"
import type { SessionID } from "./instabox.ts"
import type { BoxesService, ToolCall, ToolReason } from "./service.ts"

/** A boxed call the subagent cannot have, in words it reads: a home path, a box that never got ready, a failed box. */
export class BoxToolRefused extends Data.TaggedError("BoxToolRefused")<{ readonly message: string }> {}

/** A call that ran in the box. */
export interface Ran {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly bytes: Uint8Array
}

/** What a routed tool answers, in the host's tool result form (output, the model's content, metadata). */
export interface Answer {
  readonly output?: unknown
  readonly content: string | ReadonlyArray<{ readonly type: "text"; readonly text: string } | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string }>
}

/** A call in the session's box, waiting while it is not ready. */
export type InBox = (call: ToolCall) => Effect.Effect<Ran, BoxToolRefused>

/** How long a call waits for a box that is not ready: at most `tries` answers of "waited", with `pause` between. */
export interface Patience {
  readonly tries: number
  readonly pause: Effect.Effect<void>
}

const words = (reason: ToolReason): string => {
  if (reason === "box-creating") return "its box is still being made"
  if (reason === "box-paused") return "its box is paused"
  if (reason === "cert-expired") return "its box's certificate is being renewed"
  if (reason === "box-removing") return "its box is being removed: the subagent handed back or ended"
  if (reason === "create-failed") return "instabox refused to make its box"
  if (reason === "carry-failed") return "carry failed"
  return "it has no box yet (held, queued, or the box is gone)"
}

/** The refusal for a call whose box answered with a named reason. */
export const refusedFor = (reason: ToolReason, waited: boolean, detail: Option.Option<string> = Option.none()): BoxToolRefused => {
  const after = Option.getOrElse(Option.liftPredicate(", and the call waited for it", () => waited), () => "")
  const said = Option.getOrElse(Option.map(detail, (text) => ` (${text})`), () => "")
  // Its box exists and the carry into it failed: the carry's own words, first.
  if (reason === "carry-failed") return new BoxToolRefused({ message: `box: carry failed: ${Option.getOrElse(detail, () => "no reason given")}${after}; it never runs on the home host` })
  return new BoxToolRefused({ message: `box: ${reason}: ${words(reason)}${said}${after}; it never runs on the home host` })
}

/** A call through Boxes.tool for one session: a "waited" answer is asked again after `pause`, a "failed" one refuses. */
export const inBox =
  (boxes: BoxesService, session: SessionID, patience: Patience): InBox =>
  (call) =>
    Effect.gen(function* () {
      for (let attempt = 1; ; attempt++) {
        const answer = yield* boxes.tool(session, call).pipe(
          Effect.catchTags({
            HomePathRefused: (error) => Effect.fail(new BoxToolRefused({ message: `box: ${error.path} is not in the box; a boxed subagent reaches only its workspace and unit` })),
            BoxFailed: (error) => Effect.fail(new BoxToolRefused({ message: `box: ${error.reason}` })),
            NotImplemented: (error) => Effect.fail(new BoxToolRefused({ message: `box: ${error.what} is not implemented` })),
          }),
        )
        if (answer.kind === "ran") {
          const ran: Ran = { exitCode: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr ?? "", bytes: answer.bytes ?? new TextEncoder().encode(answer.stdout) }
          return ran
        }
        if (answer.kind === "failed") return yield* refusedFor(answer.reason, attempt > 1, Option.fromUndefinedOr(answer.detail))
        if (attempt >= patience.tries) return yield* refusedFor(answer.reason, true)
        yield* patience.pause
      }
    })

/** A channel to `argv` in the session's box (a kernel worker's), waiting while it is not ready: the home command. */
export const channelIn = (boxes: BoxesService, session: SessionID, patience: Patience, argv: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, BoxToolRefused> =>
  Effect.gen(function* () {
    for (let attempt = 1; ; attempt++) {
      const answer = yield* boxes.channel(session, argv).pipe(
        Effect.catchTags({
          HomePathRefused: (error) => Effect.fail(new BoxToolRefused({ message: `box: ${error.path} is not in the box` })),
          BoxFailed: (error) => Effect.fail(new BoxToolRefused({ message: `box: ${error.reason}` })),
          NotImplemented: (error) => Effect.fail(new BoxToolRefused({ message: `box: ${error.what} is not implemented` })),
        }),
      )
      if (answer.kind === "channel") return answer.argv
      if (answer.kind === "failed") return yield* refusedFor(answer.reason, attempt > 1, Option.fromUndefinedOr(answer.detail))
      if (attempt >= patience.tries) return yield* refusedFor(answer.reason, true)
      yield* patience.pause
    }
  })

/**
 * THE MAP: every tool a subagent can be offered, by where it runs for a boxed subagent.
 * - ROUTED: touches the host's processes or files; runs in the box (files.ts, runs.ts).
 * - HOME_SERVER: talks only to the home server (its sessions, queue, questions, memory store, skills, wakes): stays home.
 * - IN_BOX: the kernel, whose worker runs in the box by its own seam (below).
 * Any other tool (Code Mode's execute, apply_patch, cd, webfetch, MCP servers, machines, the repo, work, pane and image tools,
 * and any tool added later) is refused for a boxed subagent by name, so a new host tool can never run at home.
 */
export const ROUTED = ["shell", "read", "write", "edit", "glob", "grep", "job"] as const
export type RoutedTool = (typeof ROUTED)[number]

export const HOME_SERVER: ReadonlyArray<string> = [
  "subagent",
  "subagents",
  "wait",
  "cancel",
  "interrupt",
  "question",
  "ask_user_async",
  "ask_orchestrator",
  "answer_subagent",
  "todowrite",
  "skill",
  "websearch",
  "sessions_search",
  "sessions_read",
  "memory_save",
  "memory_search",
  "memory_forget",
  "wake",
  "wake_cancel",
  "wake_list",
  "principles",
  "commitments",
  "follow_up",
  "hand_back",
  "pool_available",
  "model_next",
  "queue",
  "sessions",
  "message",
]

/**
 * The tools a boxed subagent runs IN its box by their own seam, not call by call: the kernel, whose worker process the
 * kernel starts in the box over the box's channel (mods/kernel/worker/place.ts, cmd/box `place`), so a cell's own
 * code (node:fs, Bun.file, Bun.spawn, fetch, process) acts in the box and its tools.* calls come home through this map.
 */
export const IN_BOX: ReadonlyArray<string> = ["kernel"]

/** The tools a boxed subagent's session denies outright, so the host never offers them. */
export const DENIED: ReadonlyArray<string> = ["execute", "patch", "apply_patch", "cd", "webfetch", "monitor", "generate_image", "generate_video", "machine_*", "repo", "work"]

/**
 * The routed tools a boxed child's session allows on top of its agent's rules: a role denies glob and grep (its rules,
 * scripts/agents.ts PERMISSIONS, send search through the shell), but in a box they run in the box like the shell, so a
 * boxed child is offered them. job is the shell's sibling: a boxed child whose agent has the shell gets it too
 * (jobRules), routed into its box like the shell, whatever the role withholds at home.
 */
export const OFFERED: ReadonlyArray<RoutedTool> = ["glob", "grep"]

/** A permission rule as an agent or a session carries it. */
export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "ask" | "deny"
}

/** Whether a rule's action pattern (`*` a wildcard) names `action`. */
const names = (pattern: string, action: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(action)

/**
 * Whether these rules (an agent's, then its session's; the last match wins) let it run the shell on anything: the last
 * rule for the shell on every resource is not a deny. No such rule: it has no shell.
 */
export const hasShell = (rules: ReadonlyArray<Rule>): boolean => {
  const last = Option.fromUndefinedOr(rules.findLast((rule) => rule.resource === "*" && names(rule.action, "shell")))
  return Option.exists(last, (rule) => rule.effect !== "deny")
}

const JOB: Rule = { action: "job", resource: "*", effect: "allow" }

/** The rules a boxed child adds for job: allowed when its agent has the shell, none else. */
export const jobRules = (rules: ReadonlyArray<Rule>): ReadonlyArray<Rule> => [JOB].filter(() => hasShell(rules))

export const isRouted = (tool: string): tool is RoutedTool => ROUTED.some((each) => each === tool)

/** A tool's execute, of any host: the function a call reaches. */
export type Execute = (...args: never) => void

/** Marks a routed tool's execute as cmd/box's: a boxed call reaching any other execute is refused. */
export const ROUTED_MARK = "dotfiles-opencode.box/routed"
/** Whether `execute` is one cmd/box routed into the box. */
export const isMarked = (execute: Execute): boolean => Predicate.hasProperty(execute, ROUTED_MARK) && execute[ROUTED_MARK] === true

/**
 * NoBoxlessRun for one call of a boxed session, wherever it is made (the host's execute.before, or a runtime of an
 * external agent's that calls tools directly): why it is refused, or none. A tool not routed, run in the box by its own
 * seam nor home-server-only is refused, and so is a routed one whose execute is not cmd/box's (a home fallback).
 */
export const boxedRefusal = (tool: string, execute: Option.Option<Execute>): Option.Option<string> => {
  if (!allowedInBox(tool)) return Option.some(`box: ${tool} runs on the home host; this subagent's tools run in its box (shell, read, write, edit, glob, grep, job, and the kernel)`)
  if (isRouted(tool) && !Option.exists(execute, isMarked)) return Option.some(`box: ${tool} is not routed into the box here; it never runs on the home host`)
  return Option.none()
}

/** Whether a boxed subagent may call `tool` at all: routed into its box, run in it by its own seam, or home-server-only. */
export const allowedInBox = (tool: string): boolean => isRouted(tool) || HOME_SERVER.includes(tool) || IN_BOX.includes(tool)