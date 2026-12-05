// @reads all
// @reads-reason subprocess reads at mods/orchestrate/git/fleet-record.test.ts: const REAL_GIT = spawnSync(["sh", "-c", "command -v git"]).stdout.toString().trim()
import { describe, expect, test } from "bun:test"
import { tagObject, targetOfTag, VERIFIED_REF } from "@dotfiles/opencode-update/target"
import { spawnSync, write } from "bun"
import { Effect, Option } from "effect"
import { gitClone, gitInit } from "../../../tests/git-repo.ts"
import { FleetOutcome, fleetLineOf } from "../fleet.ts"
import { recordOnce, repositoryOf, sameOrigin } from "./fleet.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"

/** Git with no config of the owner's: no signing, no hooks, a fixed identity. */
const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
}

const sh = (cwd: string, command: ReadonlyArray<string>) => spawnSync([...command], { cwd, env: GIT_ENV, stdin: "ignore", stdout: "pipe", stderr: "pipe" }).stdout.toString().trim()

/** A checkout at `root/name` whose origin is the bare `root/name.git`, with `count` commits pushed to main; answers the commits, oldest first. */
const repository = (root: string, name: string, count: number) => {
  gitInit(`${root}/${name}.git`, ["-q", "--bare", "-b", "main"], GIT_ENV)
  gitInit(`${root}/${name}`, ["-q", "-b", "main"], GIT_ENV)
  const dir = `${root}/${name}`
  sh(dir, ["git", "remote", "add", "origin", `${root}/${name}.git`])
  const commits = Array.from({ length: count }, (_, at) => {
    sh(dir, ["git", "commit", "-q", "--allow-empty", "-m", `${name} ${at}`])
    return sh(dir, ["git", "rev-parse", "HEAD"])
  })
  sh(dir, ["git", "push", "-q", "origin", "main"])
  return { dir, commits }
}

/** The target the dotfiles origin's verified ref names. */
const recorded = (root: string) => targetOfTag(sh(root, ["git", "--git-dir", `${root}/dotfiles.git`, "cat-file", "tag", VERIFIED_REF]))

const record = (root: string, batch: string, header: string, program = "git") =>
  Effect.gen(function* () {
    yield* Effect.promise(() => write(`${root}/run/${batch}.md`, `# ${batch}\n\n${header}\n\nVerify the units below.\n`, { createPath: true }))
    return yield* recordOnce({ dotfiles: `${root}/dotfiles`, fork: `${root}/fork` }, Option.some(`${root}/run/${batch}-findings.md`), batch, program)
  })

/** The record of a batch whose brief is the ledger's document (`text`), no file beside any report. */
const recordText = (root: string, batch: string, header: string) =>
  recordOnce({ dotfiles: `${root}/dotfiles`, fork: `${root}/fork` }, Option.none(), batch, "git", Option.none(), Option.some(`# ${batch}\n\n${header}\n\nVerify the units below.\n`))

/** The message of the tag object the dotfiles origin's verified ref names: what every host reads. */
const tagBody = (root: string) => sh(root, ["git", "--git-dir", `${root}/dotfiles.git`, "cat-file", "tag", VERIFIED_REF]).split("\n\n").slice(1).join("\n\n")

/** A batch header as the orchestrator writes it: prose naming other commits, then the one heads line with both full commits. */
const both = (dotfiles: string, fork: string) => `Dotfiles: base 1111111a, head 2222222b; Rift detached at it. Fork: 3333333c → origin/main.\n\nHeads: dotfiles=${dotfiles} fork=${fork}`

/** Runs `body` on a scratch root with a dotfiles and a fork repository of `count` commits each, removed after. */
const onRepositories = <A>(count: number, body: (root: string, dotfiles: ReadonlyArray<string>, fork: ReadonlyArray<string>) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.acquireUseRelease(
      Effect.sync(() => sh(".", ["mktemp", "-d", "-t", "fleet-record"])),
      (root) => body(root, repository(root, "dotfiles", count).commits, repository(root, "fork", count).commits),
      (root) => Effect.sync(() => void spawnSync(["rm", "-rf", root])),
    ),
  )

const refused = (outcome: FleetOutcome) => FleetOutcome.$match(outcome, { Refused: ({ reason }) => reason, Off: () => "", Recorded: () => "", Unchanged: () => "" })

describe("the fleet's record over real git", () => {
  test(
    "B3: an accepted batch records the heads its batch file names, never the checkouts' HEADs, which stand at older commits",
    () =>
      onRepositories(3, (root, [d1, d2], [f1, f2]) =>
        Effect.gen(function* () {
          sh(`${root}/dotfiles`, ["git", "checkout", "-q", "--detach", d1])
          sh(`${root}/fork`, ["git", "checkout", "-q", "--detach", f1])
          expect(yield* record(root, "batch-7", both(d2, f2))).toEqual(FleetOutcome.Recorded({ target: { dotfiles: d2, fork: f2, batch: "batch-7" } }))
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d2, fork: f2, batch: "batch-7" }))
          expect(yield* record(root, "batch-8", both(d2, f2))).toEqual(FleetOutcome.Unchanged({ target: { dotfiles: d2, fork: f2, batch: "batch-8" } }))
          expect(sh(`${root}/dotfiles`, ["git", "rev-parse", "HEAD"])).toBe(d1)
        }),
      ),
    hangGuard("process-fixture"),
  )

  test(
    "a server restart that reads the same accepted verdict again publishes nothing: the record answers Unchanged and origin's ref stays the same tag object",
    () =>
      onRepositories(2, (root, [, d2], [, f2]) =>
        Effect.gen(function* () {
          const oid = () => sh(root, ["git", "--git-dir", `${root}/dotfiles.git`, "rev-parse", VERIFIED_REF])
          expect(yield* record(root, "batch-9", both(d2, f2))).toEqual(FleetOutcome.Recorded({ target: { dotfiles: d2, fork: f2, batch: "batch-9" } }))
          const first = oid()
          // The restart keeps nothing in memory: the record runs again from the batch file alone.
          expect(yield* record(root, "batch-9", both(d2, f2))).toEqual(FleetOutcome.Unchanged({ target: { dotfiles: d2, fork: f2, batch: "batch-9" } }))
          expect(oid()).toBe(first)
          expect(fleetLineOf("batch-9", FleetOutcome.Unchanged({ target: { dotfiles: d2, fork: f2, batch: "batch-9" } }), 0)).toEqual([
            `1970-01-01T00:00Z fleet: batch-9 accepted; the verified target is already dotfiles ${d2.slice(0, 10)}, fork ${f2.slice(0, 10)}`,
          ])
        }),
      ),
    hangGuard("process-fixture"),
  )

  test(
    "M1: a batch file with no heads line, two, a malformed one or a head nobody knows publishes nothing and says why; no kept fork stands in",
    () =>
      onRepositories(3, (root, [, d2, d3], [, f2, f3]) =>
        Effect.gen(function* () {
          const form = "`Heads: dotfiles=<40-hex sha> fork=<40-hex sha>`"
          expect(yield* record(root, "batch-1", `Dotfiles: base 1111111a, head ${d2.slice(0, 8)}. Fork prime-look: base 2222222b, head ${f2.slice(0, 10)}.`)).toEqual(
            FleetOutcome.Refused({ reason: `the batch file ${root}/run/batch-1.md has no heads line; write one, exactly ${form}` }),
          )
          expect(recorded(root)).toEqual(Option.none())
          yield* record(root, "batch-2", both(d2, f2))
          expect(refused(yield* record(root, "batch-3", `Heads: dotfiles=${d3.slice(0, 8)} fork=${f3}`))).toBe(
            `the batch file ${root}/run/batch-3.md has a malformed heads line (<Heads: dotfiles=${d3.slice(0, 8)} fork=${f3}>); write it exactly ${form}, both full commit names`,
          )
          expect(refused(yield* record(root, "batch-4", `${both(d3, f3)}\n${both(d3, f3)}`))).toBe(`the batch file ${root}/run/batch-4.md has 2 heads lines; write one, exactly ${form}`)
          expect(refused(yield* record(root, "batch-5", both("9".repeat(40), f2)))).toContain("a head the checkouts do not know")
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d2, fork: f2, batch: "batch-2" }))
        }),
      ),
    hangGuard("process-fixture"),
  )

  test(
    "M2: an accepted batch behind the current target, in either repository, never moves the fleet back; one ahead in both does",
    () =>
      onRepositories(3, (root, [d1, d2, d3], [f1, f2, f3]) =>
        Effect.gen(function* () {
          yield* record(root, "batch-y", both(d3, f2))
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d3, fork: f2, batch: "batch-y" }))
          const older = refused(yield* record(root, "batch-x", both(d2, f2)))
          expect(older).toContain(`do not both descend from the current target (dotfiles ${d3.slice(0, 10)}, fork ${f2.slice(0, 10)}, batch-y)`)
          expect(refused(yield* record(root, "batch-w", both(d3, f1)))).toContain("do not both descend")
          expect(refused(yield* record(root, "batch-v", both(d1, f3)))).toContain("do not both descend")
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d3, fork: f2, batch: "batch-y" }))
          expect(yield* record(root, "batch-z", both(d3, f3))).toEqual(FleetOutcome.Recorded({ target: { dotfiles: d3, fork: f3, batch: "batch-z" } }))
        }),
      ),
    hangGuard("process-fixture"),
  )
})

/** The git this test runs, as the wrapper below calls it. */
const REAL_GIT = spawnSync(["sh", "-c", "command -v git"]).stdout.toString().trim()

/**
 * A git for this host under which another host, `root/other` (a clone of the dotfiles origin),
 * publishes `targets` over the verified ref, one each time this host builds its tag object: after
 * this host read the ref and checked the target, before it pushes, the window two hosts accepting
 * batches at once share (the verifier's race probe). It answers the wrapper's path; the wrapper runs
 * the real git for every call.
 */
const otherHostPublishes = (root: string, targets: ReadonlyArray<{ readonly dotfiles: string; readonly fork: string; readonly batch: string }>) =>
  Effect.gen(function* () {
    gitClone(`${root}/dotfiles.git`, `${root}/other`, ["-q"], GIT_ENV)
    const tags = yield* Effect.forEach(targets, (target, at) =>
      Effect.promise(() => write(`${root}/other/.git/tag-${at}`, tagObject(target, { name: "other", email: "other@example.invalid", at: 1_794_416_400 + at }))).pipe(
        Effect.map(() => sh(`${root}/other`, ["git", "hash-object", "-t", "tag", "-w", `${root}/other/.git/tag-${at}`])),
      ),
    )
    yield* Effect.promise(() => write(`${root}/tags`, tags.map((oid) => `${oid}\n`).join("")))
    yield* Effect.promise(() =>
      write(
        `${root}/bin/git`,
        [
          "#!/bin/sh",
          `if [ "$1" = "-C" ] && [ "$2" = '${root}/dotfiles' ] && [ "$3" = "hash-object" ]; then`,
          `  n=$(cat '${root}/pushes' 2>/dev/null || echo 0)`,
          `  echo $((n + 1)) > '${root}/pushes'`,
          `  oid=$(sed -n "$((n + 1))p" '${root}/tags')`,
          `  if [ -n "$oid" ]; then '${REAL_GIT}' -C '${root}/other' push --quiet origin "+$oid:${VERIFIED_REF}"; fi`,
          "fi",
          `exec '${REAL_GIT}' "$@"`,
          "",
        ].join("\n"),
        { createPath: true },
      ),
    )
    sh(root, ["chmod", "755", `${root}/bin/git`])
    return `${root}/bin/git`
  })

/** A tag object for `target` as another host wrote it, stored in `root/<name>.tag`. */
const tagFile = (root: string, name: string, target: { readonly dotfiles: string; readonly fork: string; readonly batch: string }) =>
  Effect.promise(() => write(`${root}/${name}.tag`, tagObject(target, { name: "other", email: "other@example.invalid", at: 1_794_416_400 }))).pipe(Effect.as(`${root}/${name}.tag`))

/** Another host, a clone of the dotfiles origin, publishes `target` now. */
const otherHostPublishesNow = (root: string, target: { readonly dotfiles: string; readonly fork: string; readonly batch: string }) =>
  Effect.gen(function* () {
    gitClone(`${root}/dotfiles.git`, `${root}/other`, ["-q"], GIT_ENV)
    const oid = sh(`${root}/other`, ["git", "hash-object", "-t", "tag", "-w", yield* tagFile(root, "now", target)])
    sh(`${root}/other`, ["git", "push", "--quiet", "origin", `+${oid}:${VERIFIED_REF}`])
  })

describe("a batch whose brief is on the ledger", () => {
  test(
    "publishes the very tag body the same brief as a batch file does; no heads line or two are refused as from a file",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fromFile = yield* Effect.promise(() =>
            onRepositories(2, (root, [, d2], [, f2]) => Effect.map(record(root, "batch-7", both(d2, f2)), (outcome) => ({ outcome, body: tagBody(root), d2, f2 }))),
          )
          const fromText = yield* Effect.promise(() =>
            onRepositories(2, (root, [, d2], [, f2]) => Effect.map(recordText(root, "batch-7", both(d2, f2)), (outcome) => ({ outcome, body: tagBody(root), d2, f2 }))),
          )
          // Both scratch roots are made alike, so their commits differ only by time: the bodies name each its own.
          expect(fromText.outcome).toEqual(FleetOutcome.Recorded({ target: { dotfiles: fromText.d2, fork: fromText.f2, batch: "batch-7" } }))
          expect(fromText.body.replaceAll(fromText.d2, "D").replaceAll(fromText.f2, "F")).toBe(fromFile.body.replaceAll(fromFile.d2, "D").replaceAll(fromFile.f2, "F"))
          expect(fromText.body).toContain(fromText.d2)
          yield* Effect.promise(() =>
            onRepositories(2, (root, [, d2], [, f2]) =>
              Effect.gen(function* () {
                expect(refused(yield* recordText(root, "batch-1", "Dotfiles: head 1111111a."))).toContain("has no heads line")
                expect(refused(yield* recordText(root, "batch-2", `${both(d2, f2)}\n${both(d2, f2)}`))).toContain("has 2 heads lines")
                expect(recorded(root)).toEqual(Option.none())
              }),
            ),
          )
        }),
      ),
    hangGuard("process-fixture"),
  )
})

describe("the tag object a record pushes", () => {
  test(
    "the verifier's probe: a stale tag file left unwritable in the git directory is never what is pushed; the record publishes its own target",
    () =>
      onRepositories(3, (root, [d1, d2, d3], [f1]) =>
        Effect.gen(function* () {
          yield* record(root, "batch-x", both(d1, f1))
          const stale = `${root}/dotfiles/.git/fleet-verified.tag`
          yield* Effect.promise(() => write(stale, tagObject({ dotfiles: d1, fork: f1, batch: "batch-x" }, { name: "t", email: "t@example.invalid", at: 1_794_416_400 })))
          sh(root, ["chmod", "444", stale])
          yield* otherHostPublishesNow(root, { dotfiles: d2, fork: f1, batch: "batch-n" })
          expect(yield* record(root, "batch-y", both(d3, f1))).toEqual(FleetOutcome.Recorded({ target: { dotfiles: d3, fork: f1, batch: "batch-y" } }))
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d3, fork: f1, batch: "batch-y" }))
        }),
      ),
    hangGuard("process-fixture"),
  )

  test(
    "a stored tag object that does not name the batch's commits is refused, saying so, and nothing is pushed",
    () =>
      onRepositories(3, (root, [d1, d2, d3], [f1]) =>
        Effect.gen(function* () {
          yield* record(root, "batch-x", both(d1, f1))
          yield* otherHostPublishesNow(root, { dotfiles: d2, fork: f1, batch: "batch-n" })
          const wrong = yield* tagFile(root, "wrong", { dotfiles: d1, fork: f1, batch: "batch-x" })
          yield* Effect.promise(() =>
            write(
              `${root}/bin/git`,
              [
                "#!/bin/sh",
                `if [ "$1" = "-C" ] && [ "$2" = '${root}/dotfiles' ] && [ "$3" = "hash-object" ]; then exec '${REAL_GIT}' -C "$2" hash-object -t tag -w '${wrong}'; fi`,
                `exec '${REAL_GIT}' "$@"`,
                "",
              ].join("\n"),
              { createPath: true },
            ),
          )
          sh(root, ["chmod", "755", `${root}/bin/git`])
          expect(refused(yield* record(root, "batch-y", both(d3, f1), `${root}/bin/git`))).toContain(`does not name dotfiles ${d3.slice(0, 10)}, fork ${f1.slice(0, 10)} (batch-y): nothing pushed`)
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d2, fork: f1, batch: "batch-n" }))
        }),
      ),
    hangGuard("process-fixture"),
  )
})

describe("which checkouts the fleet covers", () => {
  test("a repository is its origin's last two path segments, whatever the URL's form", () => {
    expect(["https://github.com/cevr/dotfiles.git", "git@github.com:cevr/dotfiles.git", "ssh://git@github.com/Cevr/dotfiles/", "https://github.com/cevr/dotfiles"].map(repositoryOf)).toEqual(
      Array.from({ length: 4 }, () => "cevr/dotfiles"),
    )
    expect(repositoryOf("git@github.com:biteinc/maitred.git")).toBe("biteinc/maitred")
  })

  test(
    "a clone of the dotfiles origin (a verifier's checkout) is covered; another repository's checkout is not; a folder that is no checkout, or none, answers nothing, so the next folder decides",
    () =>
      onRepositories(1, (root) =>
        Effect.gen(function* () {
          gitClone(`${root}/dotfiles.git`, `${root}/verify-batch-1`, ["-q"], GIT_ENV)
          repository(root, "maitred", 1)
          sh(root, ["mkdir", `${root}/plain`])
          const covered = (directory: string) => sameOrigin("git", `${root}/dotfiles`, directory)
          expect(yield* Effect.all([covered(`${root}/verify-batch-1`), covered(`${root}/maitred`), covered(`${root}/plain`), covered(`${root}/missing`)])).toEqual([Option.some(true), Option.some(false), Option.none(), Option.none()])
        }),
      ),
    hangGuard("process-fixture"),
  )
})

describe("two hosts recording at once (the lease)", () => {
  test(
    "a host whose read target another host replaced before its push re-reads it: a batch behind the new target is refused, and the fleet never moves back",
    () =>
      onRepositories(3, (root, [d1, d2, d3], [f1]) =>
        Effect.gen(function* () {
          yield* record(root, "batch-x", both(d1, f1))
          const said = refused(yield* record(root, "batch-o", both(d2, f1), yield* otherHostPublishes(root, [{ dotfiles: d3, fork: f1, batch: "batch-n" }])))
          expect(said).toContain(`do not both descend from the current target (dotfiles ${d3.slice(0, 10)}, fork ${f1.slice(0, 10)}, batch-n)`)
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d3, fork: f1, batch: "batch-n" }))
        }),
      ),
    hangGuard("process-fixture"),
  )

  test(
    "a batch ahead of the target another host published meanwhile is published on the second push",
    () =>
      onRepositories(3, (root, [d1, d2, d3], [f1]) =>
        Effect.gen(function* () {
          yield* record(root, "batch-x", both(d1, f1))
          expect(yield* record(root, "batch-n", both(d3, f1), yield* otherHostPublishes(root, [{ dotfiles: d2, fork: f1, batch: "batch-o" }]))).toEqual(FleetOutcome.Recorded({ target: { dotfiles: d3, fork: f1, batch: "batch-n" } }))
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d3, fork: f1, batch: "batch-n" }))
        }),
      ),
    hangGuard("process-fixture"),
  )

  test(
    "a target that moves under both pushes is refused, saying so, and the other host's stands",
    () =>
      onRepositories(3, (root, [d1, d2, d3], [f1]) =>
        Effect.gen(function* () {
          yield* record(root, "batch-x", both(d1, f1))
          const twice = [
            { dotfiles: d2, fork: f1, batch: "batch-p" },
            { dotfiles: d2, fork: f1, batch: "batch-q" },
          ]
          expect(refused(yield* record(root, "batch-n", both(d3, f1), yield* otherHostPublishes(root, twice)))).toBe(
            `pushing ${VERIFIED_REF} was refused 2 times: another host published a target while this one recorded, or origin refused the push`,
          )
          expect(recorded(root)).toEqual(Option.some({ dotfiles: d2, fork: f1, batch: "batch-q" }))
        }),
      ),
    hangGuard("process-fixture"),
  )
})
