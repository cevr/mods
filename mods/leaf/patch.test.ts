// What counts as a patch Leaf can show: git's unified diffs in their forms
// (several files, a mode change, a binary note, a rename, format-patch mail with
// its signature, no newline at the end) parse; English in a .patch file, a hunk
// that runs short or long, text between files, a combined diff or a binary
// body does not. Every one-line deletion or duplication inside a real hunk
// breaks it.
import { expect } from "bun:test"
import { Array as Arr, Effect, Match, Option } from "effect"
import * as Seed from "../../sim/seed.ts"
import { below, generator } from "../../sim/runtime.ts"
import { parsePatch } from "./patch.ts"

const lines = (...each: ReadonlyArray<string>) => `${each.join("\n")}\n`

const TWO_FILES = lines(
  "diff --git a/code.ts b/code.ts",
  "index 1111111..2222222 100644",
  "--- a/code.ts",
  "+++ b/code.ts",
  "@@ -1,3 +1,3 @@",
  " export const a = 1",
  "-export const b = 2",
  "+export const b = 3",
  " export const c = 4",
  "@@ -10 +10,2 @@ function tail",
  " end",
  "+more",
  "diff --git a/dir with space/new.md b/dir with space/new.md",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/dir with space/new.md",
  "@@ -0,0 +1 @@",
  "+# New",
  "\\ No newline at end of file",
)

const ACCEPTED = {
  "two files, a no-newline marker": TWO_FILES,
  "a mode change only": lines("diff --git a/run.sh b/run.sh", "old mode 100644", "new mode 100755"),
  "a binary note": lines("diff --git a/logo.png b/logo.png", "index 1111111..2222222 100644", "Binary files a/logo.png and b/logo.png differ"),
  "a pure rename": lines("diff --git a/old.ts b/new.ts", "similarity index 100%", "rename from old.ts", "rename to new.ts"),
  "a bare unified diff": lines("--- notes.md", "+++ notes.md", "@@ -1 +1 @@", "-old", "+new"),
  "format-patch mail": lines("From 0123 Mon Sep 17 00:00:00 2001", "From: t <t@example.invalid>", "Subject: [PATCH] change b", "", "Why.", "---", " code.ts | 2 +-", "", TWO_FILES.trimEnd(), "-- ", "2.50.1", ""),
} as const

const REFUSED = {
  "English": "This is not a patch.\nIt only ends in .patch.\n",
  "empty": "",
  "a header with no hunk": lines("--- a/x", "+++ b/x"),
  "a hunk that runs short": lines("--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", " a"),
  "a hunk that runs long": lines("--- a/x", "+++ b/x", "@@ -1 +1 @@", "-a", "+b", "+c"),
  "text between files": lines("diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-a", "+b", "and then some words", "diff --git a/y b/y", "old mode 100644", "new mode 100755"),
  "a combined diff": lines("diff --cc file.ts", "index 1,2..3", "--- a/file.ts", "+++ b/file.ts", "@@@ -1,1 -1,1 +1,1 @@@"),
  "a binary body": lines("diff --git a/x.bin b/x.bin", "index 1111111..2222222 100644", "GIT binary patch", "literal 1", "AcmZQz"),
  "--- with no +++": lines("diff --git a/x b/x", "--- a/x", "@@ -1 +1 @@"),
  "a malformed hunk header": lines("--- a/x", "+++ b/x", "@@ -a +b @@", "-a", "+b"),
} as const

Seed.simulationTest(
  "git's forms parse; anything else is refused with where and why",
  Effect.sync(() => {
    for (const [name, text] of Object.entries(ACCEPTED)) expect([name, parsePatch(text)._tag]).toEqual([name, "Patch"])
    expect(parsePatch(TWO_FILES)).toEqual(parsePatch(ACCEPTED["format-patch mail"]))
    for (const [name, text] of Object.entries(REFUSED)) expect([name, parsePatch(text)._tag]).toEqual([name, "NotPatch"])
  }),
)

Seed.simulationTest(
  "every one-line deletion or duplication inside a hunk breaks the patch",
  Effect.sync(() => {
    const source = TWO_FILES.split("\n").slice(0, -1)
    const body = source.flatMap((line, index) => Option.toArray(Option.liftPredicate(index, () => /^[ +-]/.test(line) && !/^(?:---|\+\+\+) /.test(line))))
    const random = generator("leaf-patch")
    const broken = Array.from({ length: 200 }, () => {
      const at = body[below(random, body.length)] ?? 0
      const mutated = Match.value(below(random, 2)).pipe(
        Match.when(0, () => source.filter((_, index) => index !== at)),
        Match.orElse(() => source.flatMap((line, index) => Arr.replicate(line, 1 + Number(index === at)))),
      )
      return { at, tag: parsePatch(`${mutated.join("\n")}\n`)._tag }
    })
    expect(broken.filter((each) => each.tag !== "NotPatch")).toEqual([])
  }),
)
