// The box check's choices (scripts/box-check.ts, scripts/check-in-box.ts): which snapshots are images, which image
// a head starts from, which images a new one prunes, and that every box it makes deletes itself and gets no credential.
import { describe, expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { BOX_PREFIX, boxName, createArgs, describeImage, imageFor, imageName, imagesOf, jobOf, prunable } from "./box-check.ts"
import { flagOf, positionals } from "./check-in-box.ts"

const A = "a".repeat(40)
const B = "b".repeat(40)
const C = "c".repeat(40)
const D = "d".repeat(40)
const FORK = "f".repeat(40)

const row = (name: string, description: string, createdAt: string, status = "ready") => ({ id: `sn_${name}`, name, description, createdAt, status })
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)))
const rows = [
  row(imageName(A), describeImage({ mods: A, fork: FORK, bun: "1.4.4" }), "2026-12-18T10:00:00Z"),
  row(imageName(C), describeImage({ mods: C, fork: FORK, bun: "1.4.4" }), "2026-12-18T12:00:00Z"),
  row(imageName(B), describeImage({ mods: B, fork: FORK, bun: "1.4.4" }), "2026-12-18T11:00:00Z"),
  row(imageName(D), describeImage({ mods: D, fork: FORK, bun: "1.4.4" }), "2026-12-18T13:00:00Z", "pending"),
  row("ergo-main-044c55c4a2", "Ergo at 044c55c4a2", "2026-12-18T14:00:00Z"),
  row("mods-main-hand-made", "not one of ours", "2026-12-18T15:00:00Z"),
]
const listing = encode(rows)

describe("images", () => {
  test("only ready snapshots with an image's name and facts are images, newest first", () => {
    expect(imagesOf(listing).map((image) => image.mods)).toEqual([C, B, A])
    expect(imagesOf(listing)[0]).toEqual({ name: `mods-main-${C.slice(0, 10)}`, mods: C, fork: FORK, bun: "1.4.4", createdAt: "2026-12-18T12:00:00Z" })
    expect(imagesOf("not json")).toEqual([])
  })

  test("a new image keeps the newest three and prunes the rest, never another snapshot", () => {
    const four = encode([...rows, row(imageName(D), describeImage({ mods: D, fork: FORK, bun: "1.4.4" }), "2026-12-18T16:00:00Z")])
    expect(prunable(imagesOf(four), 3)).toEqual([imageName(A)])
    expect(prunable(imagesOf(listing), 3)).toEqual([])
  })

  it.effect("a head starts from the newest image in its history", () =>
    Effect.gen(function* () {
      const inHistory = (commits: ReadonlyArray<string>) => (commit: string) => Effect.succeed(commits.includes(commit))
      expect(yield* imageFor(imagesOf(listing), inHistory([A, B]))).toEqual(Option.some(imagesOf(listing)[1]!))
      expect(yield* imageFor(imagesOf(listing), inHistory([D]))).toEqual(Option.none())
    }),
  )
})

describe("boxes", () => {
  test("every box is named with the prefix and asks for its own deletion, no vault and no secret", () => {
    expect(boxName("Image-ABC", "x1").startsWith(BOX_PREFIX)).toBe(true)
    expect(boxName("x".repeat(80), "n")).toHaveLength(63)
    const args = createArgs("mods-check-a-1", 45, Option.some("mods-main-aaaaaaaaaa"))
    expect(args.join(" ")).toContain("--snapshot mods-main-aaaaaaaaaa --delete-after 45m --no-vault --secrets none")
    expect(createArgs("mods-check-a-1", 60, Option.none()).join(" ")).toContain("--vcpus 8 --mem-mib 16384 --delete-after 60m")
  })

  test("the job id is read from instabox exec --background", () => {
    expect(jobOf("instabox: started job 217c459e (pid 3194); follow it with: …")).toEqual(Option.some("217c459e"))
    expect(jobOf("no job")).toEqual(Option.none())
  })

  test("the head is the argument that is no flag's value", () => {
    const argv = ["--merge", "origin/main", "lane", "--limit", "20"]
    expect(positionals(argv)).toEqual(["lane"])
    expect(flagOf(argv, "--merge")).toEqual(Option.some("origin/main"))
    expect(flagOf(argv, "--log")).toEqual(Option.none())
  })
})
