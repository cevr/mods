// A replicate's checkout holds its condition's tree and nothing else (run.ts `checkoutAt`): on a generated repository
// with a secret line only in the condition's parent, in a sibling branch and in a dangling object, no object of the
// checkout, reachable or not, holds the line (by its blob's digest and by reading every object), `git rev-list --all`
// gives the one start commit, and there is no remote, reflog, alternates file or other ref; the replicate's root holds
// the checkout alone. The scorer's patch against the base (`patchOf`) is byte-equal to the one a full-history clone
// gives for the same edit (a change, a new file, a removal, a binary file and a mode change).
import { describe, expect } from "bun:test"
import { Duration, Effect, FileSystem, Option } from "effect"
import { platformTest } from "../../sim-tui/effect-test.ts"
import { gitInit } from "../../tests/git-repo.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { checkoutAt, exec, patchOf } from "./run.ts"

const SECRET = "Removed line 6b2e: the condition never shows this text."

describe("a replicate's checkout (no history)", () => {
  platformTest(
    "holds the condition's tree as one parentless commit, no object with text from outside it, and the same patch as full history",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "text-eval-nohistory-" }))
      const env = { PATH: Option.getOrElse(Option.fromUndefinedOr(import.meta.env.PATH), () => "/usr/bin:/bin"), HOME: root, GIT_CONFIG_NOSYSTEM: "1" }
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        Effect.map(exec(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", ...args], cwd, env, Duration.minutes(1)), (done) => {
          expect(done.exit, `git ${args.join(" ")}: ${done.output}`).toBe(0)
          return done.output.trim()
        })

      // The repository: base (its AGENTS.md holds the secret), the condition (one commit on it, the secret cut), a
      // sibling branch with the secret in another file, and a dangling blob of the secret alone.
      const repo = `${root}/repo`
      yield* fs.makeDirectory(repo)
      yield* Effect.sync(() => gitInit(repo, ["-q", "-b", "base"], env))
      yield* fs.writeFileString(`${repo}/AGENTS.md`, `# fixture\n\n${SECRET}\nKeep each change small.\n`)
      yield* fs.writeFileString(`${repo}/value.txt`, "old\n")
      yield* fs.writeFileString(`${repo}/gone.txt`, "to be removed\n")
      yield* fs.writeFileString(`${repo}/run.sh`, "echo run\n")
      yield* fs.writeFileString(`${repo}/.gitignore`, "ignored/\n")
      yield* git(repo, ["add", "-A"])
      yield* git(repo, ["commit", "-qm", "base"])
      yield* git(repo, ["checkout", "-q", "-b", "sibling"])
      yield* fs.writeFileString(`${repo}/sibling.md`, `${SECRET} (sibling)\n`)
      yield* git(repo, ["add", "-A"])
      yield* git(repo, ["commit", "-qm", "sibling"])
      yield* git(repo, ["checkout", "-q", "-b", "cond", "base"])
      yield* fs.writeFileString(`${repo}/AGENTS.md`, "# fixture\n\nKeep each change small.\n")
      yield* git(repo, ["add", "-A"])
      yield* git(repo, ["commit", "-qm", "condition A: cut the removed line"])
      yield* fs.writeFileString(`${root}/dangling.txt`, `${SECRET} (dangling)\n`)
      const dangling = yield* git(repo, ["hash-object", "-w", `${root}/dangling.txt`])
      const digests = [dangling, yield* git(repo, ["rev-parse", "base:AGENTS.md"]), yield* git(repo, ["rev-parse", "sibling:sibling.md"])]

      const made = yield* checkoutAt(repo, "base", "cond", `${root}/replicate`, env)
      const work = made.work
      expect(made.commitSha).toBe(yield* git(repo, ["rev-parse", "cond"]))
      expect(made.baseSha).toBe(yield* git(repo, ["rev-parse", "base"]))
      expect(yield* fs.readFileString(`${work}/AGENTS.md`)).toBe("# fixture\n\nKeep each change small.\n")
      expect(yield* git(work, ["rev-parse", "HEAD^{tree}"])).toBe(yield* git(repo, ["rev-parse", "cond^{tree}"]))

      // No object holds the secret: not by digest, not by reading each object the store has, reachable or not.
      const present = yield* Effect.forEach(digests, (digest) => Effect.map(exec(["git", "cat-file", "-e", digest], work, env, Duration.minutes(1)), (done) => done.exit === 0))
      expect(present).toEqual([false, false, false])
      const listed = yield* git(work, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)", "--unordered"])
      const objects = listed.split("\n").filter((line) => line !== "")
      const holding = yield* Effect.forEach(objects, (line) => {
        const [name = "", type = ""] = line.split(" ")
        return Effect.map(git(work, ["cat-file", type, name]), (text) => Option.liftPredicate(name, () => text.includes(SECRET)))
      })
      expect(holding.flatMap(Option.toArray)).toEqual([])
      expect(objects.filter((line) => line.endsWith(" commit")).length).toBe(1)
      const grep = yield* exec(["git", "grep", "-c", SECRET, ...(yield* git(work, ["rev-list", "--all"])).split("\n")], work, env, Duration.minutes(1))
      expect(grep.exit).toBe(1)

      // One parentless commit, one ref, no remote, no reflog, no alternates; the replicate's root holds the checkout alone.
      expect((yield* git(work, ["rev-list", "--all"])).split("\n")).toEqual([made.start])
      expect(yield* git(work, ["rev-list", "--parents", "-n", "1", "HEAD"])).toBe(made.start)
      expect(yield* git(work, ["for-each-ref", "--format=%(refname)"])).toBe("refs/heads/work")
      expect(yield* git(work, ["remote"])).toBe("")
      expect(yield* git(work, ["reflog", "--all"])).toBe("")
      expect(yield* fs.exists(`${work}/.git/objects/info/alternates`)).toBe(false)
      expect(yield* fs.exists(`${work}/.git/FETCH_HEAD`)).toBe(false)
      expect(yield* git(work, ["fsck", "--full", "--no-dangling"])).toBe("")
      expect(yield* fs.readDirectory(`${root}/replicate`)).toEqual(["work"])

      // The same edit in a full-history clone (today's runner) and in the replicate's checkout: the scorer's patch is byte-equal.
      const full = `${root}/full`
      yield* fs.makeDirectory(full)
      yield* Effect.sync(() => gitInit(full, ["-q", "-b", "work"], env))
      yield* git(full, ["fetch", "-q", "--no-tags", repo, "base"])
      yield* git(full, ["fetch", "-q", "--no-tags", repo, "cond"])
      yield* git(full, ["checkout", "-q", "-B", "work", "FETCH_HEAD"])
      const edit = (dir: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${dir}/value.txt`, "new\n")
          yield* fs.writeFileString(`${dir}/added.ts`, "export const added = 1\n")
          yield* fs.remove(`${dir}/gone.txt`)
          yield* fs.writeFile(`${dir}/blob.bin`, new Uint8Array([0, 1, 2, 255, 0, 7]))
          yield* fs.chmod(`${dir}/run.sh`, 0o755)
          yield* fs.makeDirectory(`${dir}/ignored`)
          yield* fs.writeFileString(`${dir}/ignored/cache.txt`, "not part of the work\n")
        })
      yield* edit(full)
      yield* edit(work)
      yield* git(work, ["commit", "-qam", "a commit of the replicate's own"])
      yield* git(full, ["add", "-A"])
      const expected = yield* exec(["git", "diff", "--cached", "--binary", made.baseSha], full, env, Duration.minutes(1))
      const patch = yield* patchOf(repo, made.baseSha, `${root}/replicate`, work, env)
      expect(patch).toBe(expected.output)
      expect(patch).toContain("GIT binary patch")
      expect(patch).toContain("new mode 100755")
      expect(patch).toContain("-to be removed")
      // The scorer leaves the checkout's own store as it was: no base object borrowed into it.
      expect(yield* Effect.map(exec(["git", "cat-file", "-e", made.baseSha], work, env, Duration.minutes(1)), (done) => done.exit)).not.toBe(0)
    }),
    hangGuard("process-fixture"),
  )
})
