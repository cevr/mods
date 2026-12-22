// The post-land workspace's packages against its lock file (scripts/workspace-links.ts), over a small checkout on disk.
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option, Path, type PlatformError } from "effect"
import { it } from "effect-bun-test"
import { readyWorkspace, wrongLinks } from "./workspace-links.ts"

/** A checkout of two workspaces, `cmd/pool` on `mods/box` and on the registry's `left@1.2.0`, every link in place. */
const checkout = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "workspace-links-" })
  const file = Effect.fnUntraced(function* (name: string, text: string) {
    yield* fs.makeDirectory(path.dirname(path.join(root, name)), { recursive: true })
    yield* fs.writeFileString(path.join(root, name), text)
  })
  yield* file("package.json", '{ "name": "root", "workspaces": ["mods/*", "cmd/*"] }')
  yield* file("mods/box/package.json", '{ "name": "@x/box" }')
  yield* file("cmd/pool/package.json", '{ "name": "@x/pool", "dependencies": { "@x/box": "workspace:*", "left": "^1.0.0" } }')
  // As Bun writes it: trailing commas, so JSONC.
  yield* file("bun.lock", '{ "packages": { "@x/box": ["@x/box@workspace:mods/box"], "@x/pool": ["@x/pool@workspace:cmd/pool"], "left": ["left@1.2.0", "", {}, "sha"], }, }')
  yield* file("cmd/pool/node_modules/left/package.json", '{ "version": "1.2.0" }')
  const link = path.join(root, "cmd/pool/node_modules/@x/box")
  yield* fs.makeDirectory(path.dirname(link), { recursive: true })
  const relink = fs.symlink("../../../../mods/box", link)
  yield* relink
  return { root, file, relink, unlink: fs.remove(link) }
})

/** `readyWorkspace` over stand-in steps that record their order; the install does `repair` and answers `installed`. */
const readied = Effect.fnUntraced(function* (root: string, repair: Effect.Effect<void, PlatformError.PlatformError>, installed = { ok: true, err: "" }) {
  const calls: Array<string> = []
  const problem = yield* readyWorkspace({
    root,
    install: Effect.sync(() => calls.push("install")).pipe(Effect.andThen(Effect.orDie(repair)), Effect.as(installed)),
    link: Effect.sync(() => {
      calls.push("link")
      return { ok: true, err: "" }
    }),
    log: () => {},
  })
  return { calls, problem }
})

describe("the post-land workspace's package links", () => {
  it.live.layer(BunServices.layer)("a checkout linked as its lock says installs nothing", () =>
    Effect.gen(function* () {
      const at = yield* checkout
      expect(yield* readied(at.root, Effect.void)).toEqual({ calls: ["link"], problem: Option.none() })
    }).pipe(Effect.scoped),
  )

  it.live.layer(BunServices.layer)("a workspace link missing since an older install is repaired before the run, then the fork is linked", () =>
    Effect.gen(function* () {
      const at = yield* checkout
      yield* at.unlink
      expect(yield* wrongLinks(at.root)).toEqual(["cmd/pool -> @x/box (not linked)"])
      expect(yield* readied(at.root, at.relink)).toEqual({ calls: ["install", "link"], problem: Option.none() })
    }).pipe(Effect.scoped),
  )

  it.live.layer(BunServices.layer)("a package at another version than the lock's, and a dependency the lock lacks, are wrong", () =>
    Effect.gen(function* () {
      const at = yield* checkout
      yield* at.file("cmd/pool/node_modules/left/package.json", '{ "version": "1.1.0" }')
      yield* at.file("mods/box/package.json", '{ "name": "@x/box", "devDependencies": { "right": "1.0.0" } }')
      expect(yield* wrongLinks(at.root)).toEqual(["mods/box -> right (not in bun.lock)", "cmd/pool -> left (at 1.1.0, locked 1.2.0)"])
    }).pipe(Effect.scoped),
  )

  it.live.layer(BunServices.layer)("an install that fails, or leaves a link missing, is refused by name", () =>
    Effect.gen(function* () {
      const at = yield* checkout
      yield* at.unlink
      const failed = yield* readied(at.root, Effect.void, { ok: false, err: "lockfile is frozen" })
      expect(failed.problem).toEqual(Option.some(`bun install --frozen-lockfile in ${at.root} failed: lockfile is frozen`))
      expect(yield* readied(at.root, Effect.void)).toEqual({
        calls: ["install"],
        problem: Option.some(`${at.root} still has package links missing or stale after bun install --frozen-lockfile: cmd/pool -> @x/box (not linked)`),
      })
    }).pipe(Effect.scoped),
  )
})
