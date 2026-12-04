// The memory provider keeps what a Layer may also owe: a word to its other
// hosts, outside stores and the sign-in mark.
import { Effect, Layer, Option } from "effect"
import { type AccountId, Answer, keyOf, type Provider, ProviderId, rolling, type Window, windowOfKey } from "../domain.ts"
import { type ProbeWindow, type ReportProbe, reportLaws, signInLaws, storesLaws, type StoresProbe, T0 } from "../laws.ts"
import * as MemoryProvider from "./provider.ts"
import * as MemoryReports from "./reports.ts"

const SECRET = "memory-secret-0002"

const plain: Provider = { id: ProviderId.make("memory"), name: "Memory", integrations: ["memory"], login: "app", windows: [keyOf(rolling(300)), keyOf(rolling(10_080))], resets: false, admission: { placement: "client", gated: false } }
const data: Provider = { ...plain, reports: true }

const windowOf = (window: ProbeWindow): ReadonlyArray<Window> =>
  Option.toArray(Option.map(windowOfKey(window.key), (found) => ({ span: found.span, ...Option.match(found.model, { onNone: () => ({}), onSome: (model) => ({ model }) }), used: window.used, resetsAt: window.resetsAt })))

interface Slot {
  held: Option.Option<MemoryProvider.World>
}

const reporting = (): ReportProbe => {
  const host = MemoryReports.world()
  return {
    layer: Layer.unwrap(Effect.map(MemoryProvider.world(data), (made) => {
      made.report = Option.some(MemoryReports.report(host))
      return MemoryProvider.layer(made)
    })),
    secret: SECRET,
    read: Effect.sync(() => {
      host.record = Option.some({ at: T0, host: "law-host", accounts: [{ label: "one", used: 0.4, resetsAt: T0 + 60_000 }, { label: "two", used: 1 }] })
    }),
  }
}

const probe = (): StoresProbe => {
  const slot: Slot = { held: Option.none() }
  const held = Effect.sync(() => Option.getOrThrow(slot.held))
  return {
    layer: Layer.unwrap(Effect.map(MemoryProvider.world(plain), (made) => {
      slot.held = Option.some(made)
      return MemoryProvider.layer(made)
    })),
    secret: SECRET,
    signIn: (account: AccountId, windows) =>
      Effect.map(held, (world) => {
        world.accounts.set(account, { provider: world.provider.id, id: account, label: `${account}@example.test` })
        world.windows.set(account, windows.flatMap(windowOf))
      }),
    signOut: (account) => Effect.map(held, (world) => void world.accounts.set(account, { provider: world.provider.id, id: account, signIn: true })),
    fail: Effect.map(held, (world) => void (world.failing = Option.some("network"))),
    mend: Effect.map(held, (world) => void (world.failing = Option.none())),
    carry: () => Effect.void,
    limited: (until) => Answer.Http({ status: 429, header: (name) => Option.liftPredicate(String(until), () => name === MemoryProvider.RESET_HEADER), body: Option.none(), model: Option.none() }),
    ordinary: Answer.Http({ status: 200, header: () => Option.none(), body: Option.some("ok"), model: Option.none() }),
    store: (dir, accounts, skipped) =>
      Effect.map(held, (world) => {
        for (const account of accounts) world.accounts.set(account, { provider: world.provider.id, id: account })
        world.stores.push({ kind: "store", dir, accounts: [...accounts], skipped: [...skipped] })
      }),
  }
}

reportLaws("memory provider that reports", reporting)
signInLaws("memory provider", probe)
storesLaws("memory provider", probe)
