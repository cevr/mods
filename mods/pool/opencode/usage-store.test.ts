import { Effect, Match, Option, type Schema } from "effect"
import { usageRetentionLaws, usageStoreLaws } from "../provider/laws.ts"
import type { Storage } from "./ledger.ts"
import * as HostUsage from "./usage-store.ts"

/** The plugin's storage in memory, one entry a page so every read walks the pages, and broken while `broken`. */
const storageOf = () => {
  const entries = new Map<string, Schema.Json>()
  const state = { broken: false }
  const open = <A>(run: () => A) =>
    Effect.suspend(() => Match.value(state.broken).pipe(Match.when(true, () => Effect.fail("storage down")), Match.orElse(() => Effect.sync(run))))
  const storage: Storage = {
    scan: ({ prefix, after }) =>
      open(() => {
        const keys = [...entries.keys()].filter((each) => each.startsWith(prefix) && Option.match(Option.fromUndefinedOr(after), { onNone: () => true, onSome: (last) => each > last })).sort()
        const page = keys.slice(0, 1).map((key) => ({ key, value: entries.get(key) }))
        return Option.match(Option.liftPredicate(keys, (all) => all.length > 1), {
          onNone: () => ({ entries: page }),
          onSome: (all) => ({ entries: page, next: all[0] }),
        })
      }),
    set: (key, value) => open(() => void entries.set(key, value)),
    remove: (key) => open(() => void entries.delete(key)),
  }
  return { storage, state }
}

const probe = () => {
  const { storage, state } = storageOf()
  return {
    layer: HostUsage.layer(storage),
    spoil: Effect.sync(() => void (state.broken = true)),
    mend: Effect.sync(() => void (state.broken = false)),
  }
}

usageStoreLaws("the host's UsageStore in the plugin's storage", probe)
usageRetentionLaws("the host's UsageStore in the plugin's storage", probe)
