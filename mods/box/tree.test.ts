// The nesting laws (mods/box/BoxTree.tla), owed by the nesting implementation: several starters share one
// fake instabox provider. A box started with role orchestrator runs its own server and is a starter too.
import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { boxNameOf, CREATE_CREDENTIAL, lineageOf, ROOT_HOST, secretName, type BoxName } from "./instabox.ts"
import { fakeInstabox } from "./fake.ts"
import { owedLaw } from "./owed.ts"
import { withTree } from "./scenario.ts"
import type { BoxConfig, BoxError } from "./service.ts"

const worker = (secrets: ReadonlyArray<ReturnType<typeof secretName>> = []): BoxConfig => ({ role: "worker", secrets })
const orchestrator = (secrets: ReadonlyArray<ReturnType<typeof secretName>> = []): BoxConfig => ({ role: "orchestrator", secrets })
const options = { cap: 3, maxDepth: 3 }

const tolerateRefusal = <A>(effect: Effect.Effect<A, BoxError>): Effect.Effect<A | void, BoxError> =>
  Effect.catch(effect, (error) => {
    if (error._tag === "BoxFailed") return Effect.void
    return Effect.fail(error)
  })

const removesOf = (fake: { readonly calls: ReadonlyArray<{ readonly op: string; readonly box?: BoxName }> }, box: BoxName): number =>
  fake.calls.filter((call) => call.op === "remove" && call.box === box).length

describe("box tree laws", () => {
  owedLaw("OrgCapHolds", "at most N boxes in the whole tree, counted from the provider list, not one starter's memory", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      yield* withTree(fake, { cap: 1, maxDepth: 2 }, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator())
          yield* tree.reconcile(ROOT_HOST)
          expect(fake.boxes.size).toBe(1)
          // The orchestrator box runs its own server and asks for a worker: the org cap is already full.
          yield* tree.request("ses_a", "ses_b", worker())
          yield* tree.reconcile("ses_a")
          yield* tree.reconcile(ROOT_HOST)
          expect(fake.boxes.size).toBeLessThanOrEqual(1)
          const listed = yield* tree.list()
          expect(listed.length).toBeLessThanOrEqual(1)
          const pending = yield* tree.state("ses_a", "ses_b")
          expect(Option.isNone(pending.box)).toBe(true)
        }),
      )
    }),
  )

  owedLaw("DepthHolds", "no box is deeper than the depth cap D", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      yield* withTree(fake, { cap: 3, maxDepth: 1 }, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator())
          yield* tree.reconcile(ROOT_HOST)
          expect(fake.boxes.size).toBe(1)
          // A at depth 1 may not start a box at depth 2.
          yield* tolerateRefusal(tree.request("ses_a", "ses_b", worker()))
          yield* tree.reconcile("ses_a")
          yield* tree.reconcile(ROOT_HOST)
          expect(fake.boxes.has(boxNameOf("ses_b", "ses_a"))).toBe(false)
          expect(fake.boxes.size).toBe(1)
        }),
      )
    }),
  )

  owedLaw("LineageNames", "every listed box shows its root, parent and session (its metadata, checked against its name), so list() alone rebuilds the tree", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      yield* withTree(fake, options, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator())
          yield* tree.reconcile(ROOT_HOST)
          yield* tree.request("ses_a", "ses_b", worker())
          yield* tree.reconcile("ses_a")
          const listed = yield* tree.list()
          expect(listed.length).toBe(2)
          const parsed = listed.map(lineageOf)
          expect(parsed.every(Option.isSome)).toBe(true)
          const lineages = parsed.filter(Option.isSome).map((option) => option.value)
          const a = Option.fromUndefinedOr(lineages.find((lineage) => lineage.session === "ses_a"))
          const b = Option.fromUndefinedOr(lineages.find((lineage) => lineage.session === "ses_b"))
          expect(a).toEqual(Option.some({ root: ROOT_HOST, parent: ROOT_HOST, session: "ses_a" }))
          expect(b).toEqual(Option.some({ root: ROOT_HOST, parent: "ses_a", session: "ses_b" }))
          for (const lineage of lineages) {
            expect(lineage.root).toBe(ROOT_HOST)
            expect(lineage.parent === ROOT_HOST || lineage.parent === "ses_a").toBe(true)
          }
        }),
      )
    }),
  )

  owedLaw("SubtreeRemoved", "when a starter ends, is cancelled or is lost, every box below it is eventually removed by the nearest live ancestor", () =>
    Effect.gen(function* () {
      // A middle orchestrator is lost (its box crashed): the root's reaper removes the orphaned worker.
      const lost = fakeInstabox()
      yield* withTree(lost, options, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator())
          yield* tree.reconcile(ROOT_HOST)
          yield* tree.request("ses_a", "ses_b", worker())
          yield* tree.reconcile("ses_a")
          expect(lost.boxes.has(boxNameOf("ses_b", "ses_a"))).toBe(true)
          lost.crash(boxNameOf("ses_a"))
          yield* tree.lose("ses_a")
          yield* tree.reconcile(ROOT_HOST)
          expect(lost.boxes.has(boxNameOf("ses_b", "ses_a"))).toBe(false)
          expect(lost.boxes.size).toBe(0)
        }),
      )
      // A cancelled orchestrator takes its worker with it.
      const cancelled = fakeInstabox()
      yield* withTree(cancelled, options, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator())
          yield* tree.reconcile(ROOT_HOST)
          yield* tree.request("ses_a", "ses_b", worker())
          yield* tree.reconcile("ses_a")
          yield* tree.cancel(ROOT_HOST, "ses_a")
          yield* tree.reconcile(ROOT_HOST)
          expect(cancelled.boxes.size).toBe(0)
        }),
      )
    }),
  )

  owedLaw("LeafStartsNothing", "a worker box holds no create credential and starts nothing; only orchestrator boxes may start boxes", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      yield* withTree(fake, options, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_w", worker([secretName("GH_TOKEN")]))
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator([secretName("GH_TOKEN")]))
          yield* tree.reconcile(ROOT_HOST)
          const createdWorker = fake.created.find((spec) => spec.name === boxNameOf("ses_w"))
          const createdOrchestrator = fake.created.find((spec) => spec.name === boxNameOf("ses_a"))
          expect(Option.isSome(Option.fromUndefinedOr(createdWorker))).toBe(true)
          expect(Option.isSome(Option.fromUndefinedOr(createdOrchestrator))).toBe(true)
          const workerSecrets = Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(createdWorker), (spec) => Option.fromUndefinedOr(spec.secrets)), () => [])
          const orchestratorSecrets = Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(createdOrchestrator), (spec) => Option.fromUndefinedOr(spec.secrets)), () => [])
          expect(workerSecrets).not.toContain(CREATE_CREDENTIAL)
          expect(orchestratorSecrets).toContain(CREATE_CREDENTIAL)
          const workerRole = Option.flatMap(Option.fromUndefinedOr(createdWorker), (spec) => Option.fromUndefinedOr(spec.role))
          expect(workerRole).toEqual(Option.some("worker"))
          // A worker box is not a starter: asking it to start a box is refused.
          const refused = yield* Effect.flip(tree.request("ses_w", "ses_c", worker()))
          expect(refused._tag).toBe("BoxFailed")
          expect(fake.boxes.has(boxNameOf("ses_c", "ses_w"))).toBe(false)
        }),
      )
    }),
  )

  owedLaw("NoDoubleReap", "two ancestors reaping the same orphan remove it once and neither fails", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      yield* withTree(fake, options, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator())
          yield* tree.reconcile(ROOT_HOST)
          yield* tree.request("ses_a", "ses_b", worker())
          yield* tree.reconcile("ses_a")
          const boxB = boxNameOf("ses_b", "ses_a")
          yield* tree.cancel("ses_a", "ses_b")
          yield* tree.reconcile(ROOT_HOST)
          yield* tree.reconcile("ses_a")
          yield* tree.reconcile(ROOT_HOST)
          expect(fake.boxes.has(boxB)).toBe(false)
          expect(removesOf(fake, boxB)).toBe(1)
        }),
      )
    }),
  )

  owedLaw("HandBackClimbs", "a child's hand-back reaches its own starter, and a starter hands back only after its subtree handed back or was removed", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      yield* withTree(fake, options, (tree) =>
        Effect.gen(function* () {
          yield* tree.request(ROOT_HOST, "ses_a", orchestrator())
          yield* tree.reconcile(ROOT_HOST)
          yield* tree.request("ses_a", "ses_b", worker())
          yield* tree.reconcile("ses_a")
          // A may not hand back while its worker B is live.
          const early = yield* Effect.flip(tree.handBack(ROOT_HOST, "ses_a"))
          expect(early._tag).toBe("BoxFailed")
          expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(true)
          // B hands back to its own starter A; A's record is told.
          yield* tree.handBack("ses_a", "ses_b")
          yield* tree.reconcile("ses_a")
          expect(fake.boxes.has(boxNameOf("ses_b", "ses_a"))).toBe(false)
          const told = yield* tree.starterState("ses_a")
          expect(told.told).toContain("ses_b")
          // Now A may hand back to the root host.
          yield* tree.handBack(ROOT_HOST, "ses_a")
          yield* tree.reconcile(ROOT_HOST)
          expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(false)
        }),
      )
    }),
  )
})
