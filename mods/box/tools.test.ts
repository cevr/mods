// The seam laws owed by units 2 to 4: a file the worker writes lives in its box and not at home, a home path
// is refused, Secrets cross as names only, and the orchestrator names any snapshot or template.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path } from "effect"
import { boxNameOf, ROOT_HOST, secretName, type SecretName } from "./instabox.ts"
import { fakeInstabox } from "./fake.ts"
import { law } from "./owed.ts"
import { withBoxes } from "./scenario.ts"

const REASONS = ["box-creating", "box-paused", "box-not-ready", "cert-expired", "box-removing"]

describe("box seam laws", () => {
  law("NoBoxlessRun", "a file the worker writes exists in the box and not at home; a home path is refused", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      yield* withBoxes(fake, 2, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_write", { secrets: [secretName("GH_TOKEN")] })
          const pending = yield* boxes.tool("ses_write", { tool: "write", path: "work/early.txt", content: "early" })
          expect(pending.kind).not.toBe("ran")
          if (pending.kind !== "ran") expect(REASONS).toContain(pending.reason)
          yield* boxes.reconcile()
          const ran = yield* boxes.tool("ses_write", { tool: "write", path: "work/notes.txt", content: "hello from the box" })
          expect(ran.kind).toBe("ran")
          const box = Option.fromUndefinedOr(fake.boxes.get(boxNameOf("ses_write")))
          expect(Option.map(box, (found) => found.files.get("work/notes.txt"))).toEqual(Option.some("hello from the box"))
          expect(fake.home.size).toBe(0)
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          expect(yield* fs.exists(path.resolve("work/notes.txt"))).toBe(false)
          for (const homePath of ["/Users/someone/notes.txt", "~/notes.txt", "../escape.txt"]) {
            const refused = yield* Effect.flip(boxes.tool("ses_write", { tool: "write", path: homePath, content: "no" }))
            expect(refused._tag).toBe("HomePathRefused")
          }
          for (const call of fake.calls) {
            if (call.op !== "exec") continue
            for (const arg of Option.getOrElse(Option.fromUndefinedOr(call.argv), () => [])) {
              expect(arg.includes("/Users/someone") || arg.startsWith("~/") || arg.includes("..")).toBe(false)
            }
          }
          expect(fake.home.size).toBe(0)
        }),
      )
    }).pipe(Effect.provide(BunServices.layer)),
  )

  law("SecretsByName", "Secrets are passed as names only: no value ever crosses the seam", () =>
    Effect.gen(function* () {
      expect(() => secretName("ghp_abc123")).toThrow()
      expect(() => secretName("GH_TOKEN=ghp_abc123")).toThrow()
      expect(() => secretName("gh token")).toThrow()
      const names = [secretName("GH_TOKEN"), secretName("OPENCODE_API_KEY")]
      const fake = fakeInstabox()
      yield* withBoxes(fake, 2, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_secret", { secrets: names })
          yield* boxes.reconcile()
          const first = Option.fromUndefinedOr(fake.created[0])
          expect(Option.isSome(first)).toBe(true)
          if (Option.isSome(first)) {
            expect(first.value.secrets).toEqual(names)
            for (const name of Option.getOrElse(Option.fromUndefinedOr(first.value.secrets), () => [])) expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/)
            for (const key of Object.keys(first.value)) expect(["name", "role", "snapshot", "template", "secrets", "vcpus", "memMib", "lineage"]).toContain(key)
            // The lineage (the box's metadata) is the session's ids and nothing else: no Secret rides in it.
            expect(first.value.lineage).toEqual({ root: ROOT_HOST, parent: ROOT_HOST, session: "ses_secret" })
          }
          // The seam's type: a raw value cannot be typed as a SecretName.
          // @ts-expect-error -- a Secret value is unrepresentable where a SecretName is expected
          const raw: SecretName = "ghp_abc123"
          expect(`${raw}`).toBe("ghp_abc123")
        }),
      )
    }),
  )

  law("AnySnapshotTemplate", "the orchestrator names any snapshot or template; nothing project-specific is built in", () =>
    Effect.gen(function* () {
      const fakeSnapshot = fakeInstabox()
      yield* withBoxes(fakeSnapshot, 2, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_snapshot", { snapshot: "any-linux-snapshot", secrets: [] })
          yield* boxes.reconcile()
          const first = Option.fromUndefinedOr(fakeSnapshot.created[0])
          expect(Option.map(first, (spec) => Option.fromUndefinedOr(spec.snapshot))).toEqual(Option.some(Option.some("any-linux-snapshot")))
          expect(Option.map(first, (spec) => Option.fromUndefinedOr(spec.template))).toEqual(Option.some(Option.none()))
        }),
      )
      const fakeTemplate = fakeInstabox()
      yield* withBoxes(fakeTemplate, 2, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_template", { template: "any-mac-template", secrets: [] })
          yield* boxes.reconcile()
          const first = Option.fromUndefinedOr(fakeTemplate.created[0])
          expect(Option.map(first, (spec) => Option.fromUndefinedOr(spec.template))).toEqual(Option.some(Option.some("any-mac-template")))
          expect(Option.map(first, (spec) => Option.fromUndefinedOr(spec.snapshot))).toEqual(Option.some(Option.none()))
        }),
      )
      const fakeNone = fakeInstabox()
      yield* withBoxes(fakeNone, 2, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_none", { secrets: [] })
          yield* boxes.reconcile()
          const first = Option.fromUndefinedOr(fakeNone.created[0])
          expect(Option.map(first, (spec) => Option.fromUndefinedOr(spec.snapshot))).toEqual(Option.some(Option.none()))
          expect(Option.map(first, (spec) => Option.fromUndefinedOr(spec.template))).toEqual(Option.some(Option.none()))
        }),
      )
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const self = yield* path.fromFileUrl(new URL("./tools.test.ts", import.meta.url))
      const dir = path.dirname(self)
      const files = (yield* fs.readDirectory(dir)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      for (const file of files) {
        const text = yield* fs.readFileString(path.join(dir, file))
        expect(text.toLowerCase()).not.toContain("ergo")
      }
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
