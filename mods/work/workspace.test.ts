import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { explainRefusal, holds, ownUncommitted, removal, type RemoveRefused, type Workspace } from "./workspace.ts"

const RIFT: Workspace = {
  path: "/code/.work/app/feat-x",
  source: false,
  children: [],
  git: true,
  branch: "feat/x",
  head: "abc1234",
  uncommitted: [],
  unpushed: [],
  stashes: 0,
}

/** The refusal of removing `workspace`, or undefined when it may go. */
const refusal = (workspace: Workspace, force = false, sessionDirectory = "/code/app"): RemoveRefused | undefined => {
  const exit = Effect.runSyncExit(removal(workspace, { force, sessionDirectory }))
  if (Exit.isSuccess(exit)) return undefined
  const reason = exit.cause.reasons.find((item) => item._tag === "Fail")
  return reason?._tag === "Fail" ? reason.error : undefined
}

describe("removing a Rift", () => {
  test("a clean Rift away from the session may go", () => expect(refusal(RIFT)).toBeUndefined())

  test("work found nowhere else is refused and named, unless forced", () => {
    const busy = { ...RIFT, uncommitted: [" M src/a.ts", "?? notes.md"], unpushed: ["d85f04d only here"], stashes: 1 }
    const refused = refusal(busy)
    expect(refused?._tag).toBe("WorkUnsaved")
    expect(explainRefusal(refused!)).toBe(
      [
        "/code/.work/app/feat-x holds work found nowhere else:",
        "2 uncommitted change(s):",
        "   M src/a.ts",
        "  ?? notes.md",
        "1 commit(s) on no remote and in no branch of its source:",
        "  d85f04d only here",
        "1 stash entry",
        "Commit and push it, or pass force: true to remove it anyway (it goes to the trash until the next gc).",
      ].join("\n"),
    )
    expect(refusal(busy, true)).toBeUndefined()
  })

  test("a Rift outside Git cannot be checked, so it goes only when forced", () => {
    const plain = { ...RIFT, git: false, branch: undefined }
    expect(explainRefusal(refusal(plain)!)).toContain("is not a Git checkout")
    expect(refusal(plain, true)).toBeUndefined()
  })

  test("a warm source, a Rift holding the session and a Rift with Rifts of its own are refused even when forced", () => {
    expect(refusal({ ...RIFT, source: true }, true)?._tag).toBe("SourceKept")
    expect(refusal(RIFT, true, "/code/.work/app/feat-x/src")?._tag).toBe("SessionInside")
    expect(refusal(RIFT, true, "/code/.work/app/feat-x")?._tag).toBe("SessionInside")
    expect(refusal(RIFT, true, "/code/.work/app/feat-xy")).toBeUndefined()
    const parent = { ...RIFT, children: ["/code/.work/feat-x/inner"] }
    expect(explainRefusal(refusal(parent, true)!)).toBe(
      "/code/.work/app/feat-x has workspaces of its own, which would go with it. Remove them first:\n  /code/.work/feat-x/inner",
    )
  })

  test("a path holds itself and what is under it, not a sibling that shares its prefix", () => {
    expect(holds("/a/b", "/a/b")).toBe(true)
    expect(holds("/a/b/", "/a/b/c")).toBe(true)
    expect(holds("/a/b", "/a/bc")).toBe(false)
  })
})

/** A seeded generator: the same paths every run. */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state % below
  }
}

// A base checkout's own untracked files (a runtime skills/.system/, symlinked skills) show untracked in each workspace
// copied from it; they are the base's, so they keep no removal back. A file untracked here alone still does.
describe("a Rift's own uncommitted work, beside its base's untracked files", () => {
  const FILES = ["skills/.system/a/SKILL.md", "skills/.system/b.md", "skills/dew", "skills/rex/SKILL.md", "notes.md", "src/new.ts"]
  /** `git status --porcelain`'s untracked lines for `files`: a directory every file of which is untracked shows as one line. */
  const statusOf = (files: ReadonlyArray<string>, tracked: ReadonlyArray<string>): ReadonlyArray<string> => {
    const shown = new Set<string>()
    for (const file of files) {
      const dirs = file.split("/").slice(0, -1).map((_, at, parts) => `${parts.slice(0, at + 1).join("/")}/`)
      const collapsed = dirs.find((dir) => !tracked.some((each) => each.startsWith(dir)))
      shown.add(collapsed ?? file)
    }
    return [...shown].sort().map((path) => `?? ${path}`)
  }

  test("over random path sets: a file untracked here and not in the base keeps the Rift; one untracked in both never does", () => {
    const pick = randomOf(1213)
    const tracked = ["skills/.system/keep.md", "skills/rex/README.md", "src/index.ts"]
    for (let round = 0; round < 500; round++) {
      const here = FILES.filter(() => pick(2) === 1)
      const base = FILES.filter(() => pick(2) === 1)
      const changed = pick(4) === 0 ? [" M src/index.ts"] : []
      const uncommitted = [...changed, ...statusOf(here, tracked)]
      const own = ownUncommitted(uncommitted, here, base)
      const fresh = here.filter((file) => !base.includes(file))
      // Every file only here is still named by a kept line; every line dropped is an untracked one the base holds whole.
      for (const file of fresh) expect(own.some((line) => line.startsWith("?? ") && (line.slice(3) === file || (line.endsWith("/") && file.startsWith(line.slice(3)))))).toBe(true)
      for (const line of uncommitted.filter((each) => !own.includes(each))) {
        expect(line.startsWith("?? ")).toBe(true)
        const path = line.slice(3)
        expect(here.filter((file) => file === path || (path.endsWith("/") && file.startsWith(path))).every((file) => base.includes(file))).toBe(true)
      }
      for (const line of changed) expect(own).toContain(line)
      expect(refusal({ ...RIFT, uncommitted: own }) === undefined).toBe(fresh.length === 0 && changed.length === 0)
    }
  })
})
