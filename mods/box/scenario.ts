// The model-based driver: seeded random interleavings of subagent and server steps over the fake seam.
// Every test runs the same interleavings and checks one law after each step.
import { Effect, Option } from "effect"
import { boxNameOf, secretName, type BoxName, type Instabox } from "./instabox.ts"
import { fakeInstabox, type FakeInstabox, type FakeScript } from "./fake.ts"
import { layer } from "./supervisor.ts"
import { Boxes, Tree, treeLayer, type BoxError, type BoxesService, type ToolCall, type ToolResult, type TreeOptions, type TreeService } from "./service.ts"

export type Life = "held" | "queued" | "running" | "waiting" | "handback" | "cancelled" | "deleted"

export interface ToolUse {
  readonly session: string
  readonly box: Option.Option<BoxName>
  readonly result: ToolResult
}

export interface World {
  readonly sessions: ReadonlyArray<string>
  readonly fake: FakeInstabox
  readonly boxes: BoxesService
  readonly life: Map<string, Life>
  readonly order: Array<string>
  action: string
  step: number
  lastTool: Option.Option<ToolUse>
}

export const SESSIONS = ["ses_a", "ses_b"] as const

/** Run `body` with a fresh Boxes layer over `fake`; the layer is provided here, at the test boundary. */
export const withBoxes = <A, E, R>(fake: Instabox, cap: number, body: (boxes: BoxesService) => Effect.Effect<A, E, R>): Effect.Effect<A, E | BoxError, R> =>
  Effect.provide(
    Effect.gen(function* () {
      const boxes = yield* Boxes
      return yield* body(boxes)
    }),
    layer(fake, { cap }),
  )

const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

const live = (life: Option.Option<Life>): boolean =>
  Option.match(life, { onNone: () => false, onSome: (value) => value === "queued" || value === "running" || value === "waiting" })

const safe = <A>(effect: Effect.Effect<A, BoxError>): Effect.Effect<A | void, BoxError> =>
  Effect.catch(effect, (error) => {
    if (error._tag === "BoxFailed") return Effect.void
    return Effect.fail(error)
  })

const callOf = (random: () => number): ToolCall => {
  if (random() < 0.5) return { tool: "shell", argv: ["echo", "hi"] }
  return { tool: "write", path: "work/note.txt", content: "hi" }
}

const config = { secrets: [secretName("GH_TOKEN")] }

type Step = (world: World, session: string, life: Option.Option<Life>, random: () => number) => Effect.Effect<void, BoxError>

const requestStep: Step = (world, session, life, random) =>
  Effect.gen(function* () {
    if (Option.isSome(life)) return
    const held = random() < 0.4
    yield* safe(world.boxes.request(session, config, { held }))
    if (held) {
      world.life.set(session, "held")
      world.action = "request-held"
      return
    }
    world.life.set(session, "queued")
    world.order.push(session)
    world.action = "request"
  })

const admitStep: Step = (world, session, life) =>
  Effect.gen(function* () {
    if (!Option.exists(life, (value) => value === "held")) return
    yield* safe(world.boxes.admit(session))
    world.life.set(session, "queued")
    world.order.push(session)
    world.action = "admit"
  })

const reconcileStep: Step = (world) =>
  Effect.gen(function* () {
    yield* safe(world.boxes.reconcile())
    for (const session of world.sessions) {
      const current = Option.fromUndefinedOr(world.life.get(session))
      if (Option.exists(current, (value) => value === "queued") && world.fake.boxes.has(boxNameOf(session))) world.life.set(session, "running")
    }
    world.action = "reconcile"
  })

const toolStep: Step = (world, session, life, random) =>
  Effect.gen(function* () {
    if (!live(life)) return
    const result = yield* world.boxes.tool(session, callOf(random))
    const last = Option.fromUndefinedOr([...world.fake.calls].reverse().find((call) => call.op === "exec"))
    world.lastTool = Option.some({ session, box: Option.flatMap(last, (call) => Option.fromUndefinedOr(call.box)), result })
    world.action = "tool"
  })

const waitStep: Step = (world, session, life) =>
  Effect.gen(function* () {
    if (!Option.exists(life, (value) => value === "running")) return
    yield* safe(world.boxes.wait(session))
    world.life.set(session, "waiting")
    world.action = "wait"
  })

const wakeStep: Step = (world, session, life) =>
  Effect.gen(function* () {
    if (!Option.exists(life, (value) => value === "waiting")) return
    yield* safe(world.boxes.wake(session))
    world.life.set(session, "running")
    world.action = "wake"
  })

const handBackStep: Step = (world, session, life) =>
  Effect.gen(function* () {
    if (!Option.exists(life, (value) => value === "running" || value === "waiting")) return
    yield* safe(world.boxes.handBack(session))
    world.life.set(session, "handback")
    world.action = "handBack"
  })

const cancelStep: Step = (world, session, life) =>
  Effect.gen(function* () {
    const cancellable = Option.match(life, { onNone: () => false, onSome: (value) => value === "held" || value === "queued" || value === "running" || value === "waiting" })
    if (!cancellable) return
    yield* safe(world.boxes.cancel(session))
    world.life.set(session, "cancelled")
    world.action = "cancel"
  })

const deletedStep: Step = (world, session, life) =>
  Effect.gen(function* () {
    if (!Option.exists(life, (value) => value !== "deleted")) return
    yield* safe(world.boxes.sessionDeleted(session))
    world.life.set(session, "deleted")
    world.action = "sessionDeleted"
  })

const restartStep: Step = (world) =>
  Effect.gen(function* () {
    yield* safe(world.boxes.restart())
    for (const session of world.sessions) {
      if (live(Option.fromUndefinedOr(world.life.get(session)))) world.life.set(session, "queued")
    }
    world.action = "restart"
  })

const pauseStep: Step = (world) =>
  Effect.sync(() => {
    const box = Option.fromUndefinedOr(world.fake.boxes.keys().next().value)
    if (Option.isSome(box)) {
      world.fake.pause(box.value)
      world.action = "pause"
    }
  })

const STEPS: ReadonlyArray<Step> = [requestStep, admitStep, reconcileStep, toolStep, waitStep, wakeStep, handBackStep, cancelStep, deletedStep, restartStep, pauseStep]

const choose = (random: () => number): Step => {
  let roll = random() * STEPS.length
  for (const step of STEPS) {
    if (roll < 1) return step
    roll -= 1
  }
  return pauseStep
}

const pickSession = (world: World, random: () => number): string => {
  const index = Math.floor(random() * world.sessions.length)
  const picked = world.sessions[index]
  if (picked) return picked
  return "ses_a"
}

export const interleave = (
  seed: number,
  invariant: (world: World) => Effect.Effect<void, unknown>,
  script: (seed: number) => FakeScript,
): Effect.Effect<void, unknown> => {
  const fake = fakeInstabox(script(seed))
  return withBoxes(fake, 1, (boxes) =>
    Effect.gen(function* () {
      const random = seeded(seed)
      const world: World = { sessions: SESSIONS, fake, boxes, life: new Map(), order: [], action: "init", step: 0, lastTool: Option.none() }
      for (let n = 0; n < 28; n++) {
        const session = pickSession(world, random)
        const life = Option.fromUndefinedOr(world.life.get(session))
        world.action = "noop"
        yield* choose(random)(world, session, life, random)
        world.step = n
        yield* invariant(world)
      }
    }),
  )
}

/** Run `body` with a fresh Tree layer over one shared `fake` provider; the layer is provided here, at the test boundary. */
export const withTree = <A, E>(fake: Instabox, options: TreeOptions, body: (tree: TreeService) => Effect.Effect<A, E>): Effect.Effect<A, E | BoxError> =>
  Effect.provide(
    Effect.gen(function* () {
      const tree = yield* Tree
      return yield* body(tree)
    }),
    treeLayer(fake, options),
  )
