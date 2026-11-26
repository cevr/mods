// The world settles explicit allow/deny rules, and keeps an `ask` pending until
// `permission.reply` answers it. An approval no rule settles is unmodelled,
// never silently permitted.
import type { Plugin } from "@opencode/plugin/effect"
import { Permission } from "@opencode/schema/permission"
import { Tool } from "@opencode/schema/tool"
import { Array as Arr, Deferred, Effect, Option, Schema } from "effect"
import type { Host } from "./host.ts"

type Assert = Plugin.Context["permission"]["assert"]
export const Blocked = Schema.TaggedStruct("Permission.BlockedError", {
  rules: Permission.Ruleset,
  permission: Schema.String,
  resources: Schema.Array(Schema.String),
})

const matches = (value: string, pattern: string) => value === pattern || pattern === "*"
const unsupportedPattern = (pattern: string) => pattern !== "*" && (pattern.includes("*") || pattern.includes("?"))

export const permissionAssert = (host: Host, unmodelled: (path: string) => () => Effect.Effect<never>): Assert =>
  (input) => Effect.gen(function* () {
    const session = yield* host.sessionOr(input.sessionID).pipe(
      Effect.mapError((error) => new Tool.Error({ message: `Session not found: ${error.sessionID}`, error })),
    )
    const id = Option.getOrElse(Option.fromUndefinedOr(input.agent), () => session.agent)
    const rules = Option.match(Option.fromUndefinedOr(host.agentsOf(session.directory).get(id)), {
      onNone: (): Permission.Ruleset => [{ action: "*", resource: "*", effect: "deny" }],
      onSome: (agent) => agent.permissions,
    })
    if (rules.some((rule) => unsupportedPattern(rule.action))) {
      return yield* unmodelled("ctx.permission.assert: action wildcard pattern")()
    }
    const relevant = rules.filter((rule) => matches(input.action, rule.action))
    if (relevant.some((rule) => unsupportedPattern(rule.resource))) {
      return yield* unmodelled("ctx.permission.assert: resource wildcard pattern")()
    }
    const outcomes = input.resources.map((resource) =>
      Option.map(Arr.findLast(relevant, (rule) => matches(resource, rule.resource)), ({ effect }) => effect),
    )
    if (outcomes.some((outcome) => Option.contains(outcome, "deny"))) {
      return yield* new Tool.Error({
        message: `Permission denied: ${input.action}`,
        error: Blocked.make({ rules: relevant, permission: input.action, resources: input.resources }),
      })
    }
    if (outcomes.every((outcome) => Option.contains(outcome, "allow"))) return
    // An `ask` rule: the request waits for the owner's reply, as packages/core/src/permission.ts `ask` keeps it.
    if (!outcomes.every((outcome) => Option.contains(outcome, "allow") || Option.contains(outcome, "ask"))) {
      return yield* unmodelled("ctx.permission.assert: approval with no rule")()
    }
    const asked = pendingOf(host)
    const reply = yield* Deferred.make<Permission.Reply>()
    const request: Permission.Request = {
      id: Permission.ID.create(),
      sessionID: input.sessionID,
      action: input.action,
      resources: input.resources,
      ...Option.match(Option.fromUndefinedOr(input.save), { onNone: () => ({}), onSome: (save) => ({ save }) }),
      ...Option.match(Option.fromUndefinedOr(input.source), { onNone: () => ({}), onSome: (source) => ({ source }) }),
    }
    asked.set(request.id, { request, reply })
    const decision = yield* Deferred.await(reply).pipe(Effect.ensuring(Effect.sync(() => asked.delete(request.id))))
    // A plain rejection stays a defect, as the host's plugin context keeps it (packages/core/src/plugin/host.ts `assert`).
    if (decision === "reject") return yield* Effect.die(Declined.make({}))
  })

/** The host's plain rejection of an ask, as packages/core/src/permission.ts names it. */
export const Declined = Schema.TaggedStruct("Permission.DeclinedError", {})

/** The asks waiting for a reply, per host. */
const pending = new WeakMap<Host, Map<string, { readonly request: Permission.Request; readonly reply: Deferred.Deferred<Permission.Reply> }>>()
const pendingOf = (host: Host) =>
  Option.getOrElse(Option.fromUndefinedOr(pending.get(host)), () => {
    const made = new Map<string, { readonly request: Permission.Request; readonly reply: Deferred.Deferred<Permission.Reply> }>()
    pending.set(host, made)
    return made
  })

type Domain = Plugin.Context["permission"]

/** One of the session's asks still waiting. */
const waiting = (host: Host, input: { readonly sessionID: string; readonly requestID: string }) =>
  Option.filter(Option.fromUndefinedOr(pendingOf(host).get(input.requestID)), (found) => found.request.sessionID === input.sessionID)
/** An ask the world does not hold: a die, as the world models no lookup failure. */
const missing = (requestID: string) => Effect.die(new Error(`sim: no pending permission ${requestID}`))

/** `permission.list`: the session's asks still waiting. */
export const permissionList = (host: Host): Domain["list"] => (input) =>
  Effect.sync(() => pendingOf(host).values().filter((each) => each.request.sessionID === input.sessionID).map((each) => each.request).toArray())

/** `permission.get`: one waiting ask of the session; a die for one that is not (the world models no lookup failure). */
export const permissionGet = (host: Host): Domain["get"] => (input) =>
  Option.match(waiting(host, input), { onNone: () => missing(input.requestID), onSome: (found) => Effect.succeed(found.request) })

/** `permission.reply`: the owner's answer to one waiting ask. */
export const permissionReply = (host: Host): Domain["reply"] => (input) =>
  Effect.suspend(() =>
    Option.match(waiting(host, input), { onNone: () => missing(input.requestID), onSome: (found) => Deferred.succeed(found.reply, input.decision).pipe(Effect.asVoid) }),
  )
