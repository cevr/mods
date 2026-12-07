// The pool's Antigravity wiring (wiring.ts, what cmd/pool/server.ts uses for
// the pool_push status rows, the `antigravity` RPC method and the tool) with
// a reading present, with no source, and with a source whose every method
// fails or dies: the pool's own answer always comes, Antigravity's rows after
// it, or one typed "unknown" row in their place.
import { describe } from "bun:test"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { Effect, Match, Option } from "effect"
import { expect, it } from "effect-bun-test"
import { OpenStatus } from "./fleet.ts"
import { GateDecision } from "./gate.ts"
import { RecordRefusal } from "./limit.ts"
import type { Source } from "./source.ts"
import { Answer } from "./state.ts"
import { AgyQuote, Availability, availability, availableLine, containedLine, failedLine, wire } from "./wiring.ts"

const ROWS = ["antigravity / Gemini · open", "  read Nov 24, 2026, 8:00:00 PM EST (now) · next read possible Nov 24, 2026, 8:05:00 PM EST"]
const RESET = Date.parse("2026-11-25T03:00:00Z")

const present: Source = {
  lines: Effect.succeed(ROWS),
  report: Effect.succeed({ host: "mac", at: RESET - 60_000, readableSignIn: true, limits: [] }),
  widths: Effect.succeed(Option.none()),
  open: (target) =>
    Effect.succeed(
      Match.value(Option.contains(target, "claude-opus-4-6")).pipe(
        Match.when(true, () => [
          {
            group: "claude-gpt",
            label: "Claude & GPT (shared)",
            answer: Answer.cases.Limited.make({ until: RESET, by: "limit" }),
            open: OpenStatus.cases.NotNow.make({ until: RESET, why: "limit", answer: Answer.cases.Limited.make({ until: RESET, by: "limit" }) }),
          },
        ]),
        Match.orElse(() => [
          {
            group: "gemini",
            label: "Gemini",
            answer: Answer.cases.Open.make({}),
            open: OpenStatus.cases.Now.make({ measured: true, answer: Answer.cases.Open.make({}) }),
          },
        ]),
      ),
    ),
  record: () => Effect.succeed(Option.none()),
  clear: () => Effect.void,
  read: () => Effect.succeed({ note: "Read now.", lines: ROWS }),
  gate: () => Effect.succeed(GateDecision.cases.Admitted.make({ group: "gemini", measured: true, answer: Answer.cases.Open.make({}), geminiFleetCount: 1, geminiAgentCount: 1 })),
  heartbeat: () => Effect.void,
  release: () => Effect.void,
}

/** Every method a defect, as a thrown exception in Antigravity's code would be. */
const dying: Source = {
  lines: Effect.die(new TypeError("lines threw")),
  report: Effect.die(new TypeError("report threw")),
  widths: Effect.die(new TypeError("widths threw")),
  open: () => Effect.die(new TypeError("open threw")),
  record: () => Effect.die(new TypeError("record threw")),
  clear: () => Effect.die(new TypeError("clear threw")),
  read: () => Effect.die(new TypeError("read threw")),
  gate: () => Effect.die(new TypeError("gate threw")),
  heartbeat: () => Effect.die(new TypeError("heartbeat threw")),
  release: () => Effect.die(new TypeError("release threw")),
}

const toolText = (agy: Availability, action: "status" | "read") =>
  Effect.map(wire(agy).tool.execute({ action }), (result) => result.content.map((part) => part.text).join("\n"))

describe("the pool's Antigravity wiring", () => {
  it.effect("a reading present: a status push carries its rows after the pool's; another action none; the RPC and the tool answer them", () =>
    Effect.gen(function* () {
      const agy = wire(Availability.Present({ source: present }))
      expect(yield* agy.pushText("status", "pool: 2 sources")).toBe(["pool: 2 sources", ...ROWS].join("\n"))
      expect(yield* agy.pushText("start", "started")).toBe("started")
      expect(yield* agy.rpc()).toEqual({ lines: ROWS })
      expect(yield* agy.rpc({ action: "open", model: "claude-opus-4-6" })).toEqual({
        groups: [
          {
            group: "claude-gpt",
            label: "Claude & GPT (shared)",
            open: false,
            measured: true,
            until: RESET,
            text: expect.stringContaining("limited until"),
          },
        ],
        lines: ROWS,
      })
      expect(yield* toolText(Availability.Present({ source: present }), "read")).toContain("Read now.")
      expect(yield* toolText(Availability.Present({ source: present }), "status")).toContain("antigravity / Gemini · open")
      // RPC record with a future `at` returns a typed FutureAt refusal (TestClock starts at 0)
      const refusedRpc = yield* agy.rpc({ action: "limit", text: "Individual quota reached. Resets in 30m.", at: 60_000 })
      expect(refusedRpc.recorded).toBe(false)
      expect(refusedRpc.refused).toEqual(RecordRefusal.cases.FutureAt.make({ at: 60_000, now: 0 }))
    }),
  )

  it.effect("no source (the option off, or its build failed): the pool's text alone, no rows, and the tool says it is off", () =>
    Effect.gen(function* () {
      const agy = wire(Availability.Off())
      expect(yield* agy.pushText("status", "pool: 2 sources")).toBe("pool: 2 sources")
      expect(yield* agy.rpc()).toEqual({ lines: [] })
      expect(yield* toolText(Availability.Off(), "status")).toContain("not read on this host")
    }),
  )

  it.effect("the agy workers' counted row follows Antigravity's rows in the status and the RPC, with the source on or off", () =>
    Effect.gen(function* () {
      const WORKERS = ["agy (Pro)  2 turns · in 4k · out 200 · cache 0 counted"]
      const on = wire(Availability.Present({ source: present }), Effect.succeed(WORKERS))
      expect(yield* on.pushText("status", "pool: 2 sources")).toBe(["pool: 2 sources", ...ROWS, ...WORKERS].join("\n"))
      expect(yield* on.rpc()).toEqual({ lines: [...ROWS, ...WORKERS] })
      expect(yield* wire(Availability.Off(), Effect.succeed(WORKERS)).rpc()).toEqual({ lines: WORKERS })
    }),
  )

  it.effect("a source whose every method dies: the pool's text still comes, with one typed unknown row; the RPC and the tool answer", () =>
    Effect.gen(function* () {
      const agy = wire(Availability.Present({ source: dying }))
      expect(yield* agy.pushText("status", "pool: 2 sources")).toBe(["pool: 2 sources", containedLine("TypeError")].join("\n"))
      expect(yield* agy.rpc()).toEqual({ lines: [containedLine("TypeError")] })
      for (const action of ["status", "read"] as const) expect(yield* toolText(Availability.Present({ source: dying }), action)).toBe(containedLine("TypeError"))
      expect(containedLine("TypeError")).toBe("antigravity · unknown: the Antigravity reader failed here (TypeError)")
    }),
  )

  it.effect("a root's answer is its availability: a source present, none as off, a failure or defect as failed with its reason, never off", () =>
    Effect.gen(function* () {
      expect(yield* availability(Effect.succeed(Option.some(present)))).toEqual(Availability.Present({ source: present }))
      expect(yield* availability(Effect.succeed(Option.none()))).toEqual(Availability.Off())
      expect(yield* availability(Effect.die(new RangeError("root died")))).toEqual(Availability.Failed({ reason: "RangeError" }))
      const failed = wire(Availability.Failed({ reason: "RangeError" }))
      expect(yield* failed.pushText("status", "pool: 2 sources")).toBe(["pool: 2 sources", failedLine("RangeError")].join("\n"))
      expect(yield* failed.rpc()).toEqual({ lines: [failedLine("RangeError")] })
      for (const action of ["status", "read"] as const) {
        const text = yield* toolText(Availability.Failed({ reason: "RangeError" }), action)
        expect(text).toBe("antigravity · unavailable: its source did not build on this host (RangeError); the antigravity option is on")
        expect(text).not.toContain("option is off")
      }
    }),
  )
})

describe("pool_available's agy line", () => {
  // Planted in agy state: a login labelled by an email, one by an account id, and a third named in a reason only.
  const widths = [{ label: "owner.one@example.com", width: 2, text: "owner.one@example.com admits 2" }, { label: "acct-7f3e9c", width: 1, text: "acct-7f3e9c admits 1" }]
  const labels = ["owner.one@example.com", "acct-7f3e9c", "work"]
  const room = Option.some({ decision: GateDecision.cases.Admitted.make({ group: "gemini", measured: true, answer: Answer.cases.Open.make({}), geminiFleetCount: 1, geminiAgentCount: 1 }), logins: Option.some(widths) })
  it.effect("says the plugin's own decision for a new start, with the gate's room, never a login's label", () =>
    Effect.sync(() => {
      expect(availableLine(Option.some({ quote: AgyQuote.cases.Runs.make({}), labels }), room)).toEqual({ lines: ["agy (gemini): runs; 2 of 3 starts fit, 1 running"], ends: [] })
      const reason = "agy: 3 running here, as many as the logins admit now (owner.one@example.com 2; acct-7f3e9c 1; work 0); this one starts when one ends or a login widens."
      const held = availableLine(Option.some({ quote: AgyQuote.cases.Held.make({ reason, until: RESET }), labels }), room)
      const [line = ""] = held.lines
      expect(line).toBe(`agy (gemini): held until ${formatNotificationTime(RESET)}: agy: 3 running here, as many as the logins admit now (a login 2; a login 1; a login 0); this one starts when one ends or a login widens.; 2 of 3 starts fit, 1 running`)
      expect(held.ends).toEqual([RESET])
      for (const label of labels) expect(line).not.toContain(label)
      const signIn = availableLine(Option.some({ quote: AgyQuote.cases.Held.make({ reason: "every agy login needs a sign-in (work, acct-7f3e9c): `bun cmd/pool/signin.ts`.", until: RESET }), labels }), Option.none())
      expect(signIn.lines).toEqual([`agy (gemini): held until ${formatNotificationTime(RESET)}: every agy login needs a sign-in (a login, a login): \`bun cmd/pool/signin.ts\`.`])
      expect(availableLine(Option.some({ quote: AgyQuote.cases.Runs.make({ untracked: "the pool tracks no agy login here" }), labels }), room).lines).toEqual(["agy: runs (unpaced: the pool tracks no agy login here)"])
    }))
  it.effect("the plugin silent: the pool's own gate verdict with a note; unknown only when the gate's quote did not answer either", () =>
    Effect.gen(function* () {
      expect(availableLine(Option.none(), room).lines).toEqual(["agy (gemini): runs; 2 of 3 starts fit, 1 running (the acp-agent plugin did not answer)"])
      expect(availableLine(Option.none(), Option.none()).lines).toEqual(["agy: unknown (the acp-agent plugin did not answer; its start decides)"])
      expect((yield* wire(Availability.Present({ source: present })).available).lines).toEqual(["agy: unknown (the acp-agent plugin did not answer; its start decides)"])
      const asked = yield* wire(Availability.Present({ source: present }), Effect.succeed([]), Effect.succeed(Option.some({ quote: AgyQuote.cases.Runs.make({}), labels }))).available
      expect(asked.lines).toEqual(["agy (gemini): runs"])
    }))
})
