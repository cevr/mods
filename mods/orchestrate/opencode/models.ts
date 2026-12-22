// The model a new subagent runs on, read from OpenCode: the agent's own
// model (or the newest of the family it names), else its parent session's, else (a session that never chose one)
// the default, as the subagent tool picks it. A lookup that fails answers
// undefined, and the call runs as it would have.
import { Effect, Layer, Option } from "effect"
import { formatRef, type ModelRef } from "../pace.ts"
import { Configured, Models, type Offered, runsOn } from "../service.ts"

export type { Offered }

/** OpenCode's lookups, as the plugin calls them, each in the parent session's directory. */
export interface Port {
  readonly session: (sessionID: string) => Effect.Effect<{ readonly directory: string; readonly model?: ModelRef }, unknown>
  readonly agentModel: (agentID: string, directory: string) => Effect.Effect<ModelRef | undefined, unknown>
  readonly defaultModel: (directory: string) => Effect.Effect<ModelRef | undefined, unknown>
  readonly offered: (directory: string) => Effect.Effect<ReadonlyArray<Offered>, unknown>
}

const orNone = Effect.catchCause(() => Effect.succeed(undefined))

/** Newest first: the latest release, then the greater id; a model with no release date is oldest. */
const newer = (a: Offered, b: Offered) => (b.time?.released ?? 0) - (a.time?.released ?? 0) || b.id.localeCompare(a.id)

/**
 * A model the catalog offers in its own right, not a mode of another: the catalog makes each mode
 * (`fast`, `ultrafast`, `pro`) a model of its own id that asks the base model's `modelID`, with the same
 * family and release. No fallback runs on one (owner, 2026-11-24: "not on SolFast anymore"); only a start
 * that asks fast runs on a fast mode (`fast`).
 */
const standard = (item: Offered) => Option.getOrElse(Option.fromUndefinedOr(item.modelID), () => item.id) === item.id

/** The model an offered item asks the provider with: its own id, or the model it is a mode of. */
const baseOf = (item: Offered) => Option.getOrElse(Option.fromUndefinedOr(item.modelID), () => item.id)

/** The catalog's name of the fast mode. */
const FAST = "fast"

/** Whether `item` is the fast mode of the model it asks (the catalog's `<id>-fast`, models-dev.ts). */
const isFast = (item: Offered) => !standard(item) && item.id === `${baseOf(item)}-${FAST}`

/**
 * Whether a start may run `item` in its fast mode: never a Claude model (owner, 2026-11-28: "I don't want Opus in
 * fast mode … I want Codex SOL in fast mode"). A Claude start asked fast, or on a fast mode already, runs standard.
 */
const runsFast = (item: Offered) => !item.id.startsWith("claude-") && !(item.family ?? "").startsWith("claude")

/** `provider/id[#variant]`, split; none without a provider. */
const partsOf = (model: string) => {
  const [ref = "", variant] = model.split("#")
  const slash = ref.indexOf("/")
  return Option.map(Option.liftPredicate(slash, (at) => at > 0), (at) => ({ providerID: ref.slice(0, at), id: ref.slice(at + 1), variant: Option.fromUndefinedOr(variant) }))
}

/** `provider/id`, at `variant` when `item` offers it. */
const named = (item: Offered, variant: Option.Option<string>) =>
  `${item.providerID}/${item.id}${Option.getOrElse(Option.map(Option.filter(variant, (wanted) => item.variants.some((each) => each.id === wanted)), (wanted) => `#${wanted}`), () => "")}`

/** The newest model of `family` on one of `providers`: the latest release, never a deprecated one nor a mode of another. */
const newestOf = (offered: ReadonlyArray<Offered>, providers: ReadonlyArray<string>, family: string) =>
  Option.fromUndefinedOr(
    offered
      .filter((item) => providers.includes(item.providerID) && item.family === family && item.status !== "deprecated" && standard(item))
      .toSorted(newer)[0],
  )

/** `item` at the effort a start runs at: the variant `named`, else the role's `effort`, whichever it offers first, else its own default. */
const atEffort = (item: Offered, named: Option.Option<string>, effort: Option.Option<string>): ModelRef => {
  const offers = (variant: string) => item.variants.some((each) => each.id === variant)
  return Option.match(Option.orElse(Option.filter(named, offers), () => Option.filter(effort, offers)), {
    onNone: () => ({ providerID: item.providerID, id: item.id }),
    onSome: (variant) => ({ providerID: item.providerID, id: item.id, variant }),
  })
}

/**
 * A model reference read against the catalog, its effort decided (`atEffort`): the model it names, else the newest of
 * the family of that name (service.ts `Configured`). An agent's config, a call's model and a resumed child's all go
 * through it, so no other path decides an effort.
 */
const configuredAs = (own: ModelRef, offered: ReadonlyArray<Offered>, effort: Option.Option<string>): Configured => {
  const decided = (item: Offered) => atEffort(item, Option.fromUndefinedOr(own.variant), effort)
  return Option.match(Option.fromUndefinedOr(offered.find((item) => item.providerID === own.providerID && item.id === own.id)), {
    onNone: () => Configured.cases.Family.make({ provider: own.providerID, family: own.id, newest: Option.map(newestOf(offered, [own.providerID], own.id), decided) }),
    onSome: (item) => Configured.cases.Model.make({ ref: decided(item) }),
  })
}

export const layer = (port: Port) => {
  const configured = Effect.fnUntraced(function* (directory: string, agentID: string, variant?: string) {
    const own = Option.fromNullishOr(yield* port.agentModel(agentID, directory).pipe(orNone))
    if (Option.isNone(own)) return Option.none<Configured>()
    const offered = Option.fromNullishOr(yield* port.offered(directory).pipe(orNone))
    return Option.some(Option.match(offered, {
      onNone: (): Configured => Configured.cases.Model.make({ ref: own.value }),
      onSome: (items) => configuredAs(own.value, items, Option.fromUndefinedOr(variant)),
    }))
  })
  const base = Effect.fnUntraced(function* (sessionID: string, agentID: string) {
    const parent = yield* port.session(sessionID)
    const own = yield* configured(parent.directory, agentID)
    if (Option.isSome(own)) {
      return { directory: parent.directory, model: Option.getOrUndefined(runsOn(own.value)) }
    }
    return { directory: parent.directory, model: parent.model ?? (yield* port.defaultModel(parent.directory)) }
  })
  /** What `read` makes of `model` as the host offers it, with the whole offer and the variant it named; none when not offered or unread. */
  const offeredAs = (sessionID: string, model: string, read: (item: Offered, offered: ReadonlyArray<Offered>, variant: Option.Option<string>) => Option.Option<string>) =>
    Option.match(partsOf(model), {
      onNone: () => Effect.succeed(Option.none<string>()),
      onSome: (parts) =>
        Effect.gen(function* () {
          const { directory } = yield* port.session(sessionID)
          const offered = yield* port.offered(directory)
          return Option.flatMap(Option.fromUndefinedOr(offered.find((item) => item.providerID === parts.providerID && item.id === parts.id)), (item) => read(item, offered, parts.variant))
        }).pipe(Effect.orElseSucceed(() => Option.none<string>())),
    })
  return Layer.succeed(Models, {
    current: (sessionID) => port.session(sessionID).pipe(orNone, Effect.map((session) => Option.fromUndefinedOr(session?.model))),
    base: Effect.fn("Models.base")(function* (sessionID: string, agentID: string) {
      return (yield* base(sessionID, agentID)).model
    }, orNone),
    configured: Effect.fn("Models.configured")(function* (sessionID: string, agentID: string, variant?: string) {
      const { directory } = yield* port.session(sessionID)
      return yield* configured(directory, agentID, variant)
    }, Effect.catchCause(() => Effect.succeed(Option.none<Configured>()))),
    variant: Effect.fn("Models.variant")(function* (sessionID: string, agentID: string, variant: string) {
      const { directory, model } = yield* base(sessionID, agentID)
      if (model === undefined) return undefined
      // Only the agent's own config names an effort for it; its parent's is the parent's.
      const own = Option.flatMap(yield* configured(directory, agentID, variant), runsOn)
      const ref = Option.getOrElse(own, () => ({ providerID: model.providerID, id: model.id }))
      const decided = Option.getOrUndefined(runsOn(configuredAs(ref, yield* port.offered(directory), Option.some(variant))))
      return decided?.variant === undefined ? undefined : formatRef(decided)
    }, orNone),
    newest: Effect.fn("Models.newest")(function* (sessionID: string, providers: ReadonlyArray<string>, family: string, variant: string) {
      const { directory } = yield* port.session(sessionID)
      const offered = yield* port.offered(directory)
      return Option.getOrUndefined(Option.map(newestOf(offered, providers, family), (found) => named(found, Option.some(variant))))
    }, orNone),
    at: Effect.fn("Models.at")(function* (sessionID: string, model: string, effort: Option.Option<string>) {
      const parts = partsOf(model)
      if (Option.isNone(parts)) return Option.none<string>()
      const { providerID, id, variant } = parts.value
      const { directory } = yield* port.session(sessionID)
      const ref = { providerID, id, ...Option.match(variant, { onNone: () => ({}), onSome: (named) => ({ variant: named }) }) }
      return Option.map(runsOn(configuredAs(ref, yield* port.offered(directory), effort)), formatRef)
    }, Effect.catchCause(() => Effect.succeed(Option.none<string>()))),
    fast: (sessionID, model) => offeredAs(sessionID, model, (item, offered, variant) => {
      if (!runsFast(item)) return Option.none()
      if (isFast(item)) return Option.some(named(item, variant))
      const mode = offered.find((each) => each.providerID === item.providerID && each.id === `${item.id}-${FAST}` && baseOf(each) === item.id && each.status !== "deprecated")
      return Option.map(Option.fromUndefinedOr(mode), (found) => named(found, variant))
    }),
    standardOf: (sessionID, model) => offeredAs(sessionID, model, (item, offered, variant) =>
      Option.flatMap(Option.liftPredicate(item, isFast), (mode) =>
        Option.map(Option.fromUndefinedOr(offered.find((each) => each.providerID === mode.providerID && each.id === baseOf(mode))), (found) => named(found, variant)),
      ),
    ),
  })
}
