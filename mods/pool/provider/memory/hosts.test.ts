// A host's list of provider host sides is the catalog's providers, each once
// and in its order, with a sign-in exactly where the data says one.
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { keyOf, type Provider, ProviderId, rolling } from "../domain.ts"
import { type Host, hostFlaws, type SignIn } from "../service.ts"
import * as MemoryProvider from "./provider.ts"

const data = (id: string, signs: boolean): Provider => {
  const base: Provider = { id: ProviderId.make(id), name: id, integrations: [id], login: "key", windows: [keyOf(rolling(300))], resets: false, admission: { placement: "client", gated: false } }
  return Option.match(Option.liftPredicate(base, () => signs), { onNone: () => base, onSome: (signing): Provider => ({ ...signing, signIn: {} }) })
}

const signIn: SignIn<ReadonlyArray<string>, string> = { run: () => Effect.succeed(0) }
type MemoryHost = Host<string, string, ReadonlyArray<string>, string>
const host = (provider: Provider, signs: boolean): MemoryHost => {
  const base: MemoryHost = { provider, layerOf: () => Layer.unwrap(Effect.map(MemoryProvider.world(provider), MemoryProvider.layer)) }
  return Option.match(Option.liftPredicate(base, () => signs), { onNone: () => base, onSome: (signing): MemoryHost => ({ ...signing, signIn }) })
}

describe("a host's list of provider host sides", () => {
  const [one, two] = [data("one", true), data("two", false)]

  test("is sound when it is the catalog's providers in order, a sign-in where the data says", () => {
    expect(hostFlaws([host(one, true), host(two, false)], [one, two])).toEqual([])
  })

  test("is told when a provider is missing, doubled or out of order, or its data and host disagree on a sign-in", () => {
    const order = "the hosts are not the catalog's providers, each once and in its order"
    expect(hostFlaws([host(two, false), host(one, true)], [one, two])).toEqual([order])
    expect(hostFlaws([host(one, true)], [one, two])).toEqual([order])
    expect(hostFlaws([host(one, true), host(one, true), host(two, false)], [one, two])).toEqual([order])
    expect(hostFlaws([host(one, false), host(two, true)], [one, two])).toEqual(["one: its data and its host disagree on a sign-in", "two: its data and its host disagree on a sign-in"])
  })
})
