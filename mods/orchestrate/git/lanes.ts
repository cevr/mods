// Fast workspace listing for orchestrate: reads work's registry once (`work --json list`) and each workspace's
// .git/HEAD, refs and .git/config directly from disk instead of calling RIFT_RPC.list (which runs rifts.inspect
// twice per workspace across all active workspaces, including dozens of internal verify/integrate workspaces).
// Returns Option.none() when workrift is active, work is absent, or directory is not in a registered work base,
// letting callers fall back to RIFT_RPC.list transparently.
import { env as processEnv, file, readableStreamToText, spawn, which } from "bun"
import { Array as Arr, Boolean as Bool, Clock, Effect, Layer, Option, Order, Schema } from "effect"
import { type FastLaneListing, type FastLaneOptions, LaneReader } from "../service.ts"
import { isInternal, isLaneOf, type Lane } from "../tools.ts"

const Rec = Schema.Struct({
  name: Schema.String,
  id: Schema.String,
  path: Schema.String,
  parent: Schema.String,
  branch: Schema.String,
  state: Schema.Struct({ _tag: Schema.String }),
})
type Rec = typeof Rec.Type

const Records = Schema.fromJsonString(Schema.Array(Rec))
const Bases = Schema.fromJsonString(Schema.Array(Schema.String))

const BASES_TTL_MS = 60_000
const STATE_TTL_MS = 60_000
const FULL_SHA = /^[0-9a-f]{40}$/i

const isMade = (record: Rec): boolean => record.state._tag !== "Trashed" && record.state._tag !== "Creating"

const holds = (parent: string, child: string): boolean => {
  const p = parent.replace(/\/+$/, "")
  const c = child.replace(/\/+$/, "")
  return c === p || c.startsWith(`${p}/`)
}

const laidOutBase = (bases: ReadonlyArray<string>, path: string): Option.Option<string> =>
  Option.fromNullishOr(/^(.*?)\/\.(?:work|rifts)\/([^/]+)\//.exec(`${path}/`)).pipe(
    Option.map((match) => `${match[1]}/${match[2]}`),
    Option.filter((base) => bases.includes(base)),
  )

/** Resolves `rel` against `base` without importing `node:path`. */
const resolveRelative = (base: string, rel: string): string => {
  if (rel.startsWith("/")) return rel
  const parts = [...base.replace(/\/+$/, "").split("/"), ...rel.split("/")]
  const out: Array<string> = []
  for (const part of parts) {
    if (part === "" || part === ".") continue
    if (part === "..") out.pop()
    else out.push(part)
  }
  return `/${out.join("/")}`
}

const runCmd = (
  argv: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Option.Option<Readonly<Record<string, string>>> = Option.none(),
): Effect.Effect<Option.Option<{ readonly code: number; readonly out: string }>> =>
  Effect.try(() =>
    spawn([...argv], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      ...Option.match(extraEnv, {
        onNone: () => ({}),
        onSome: (env) => ({ env: { ...processEnv, ...env } }),
      }),
    }),
  ).pipe(
    Effect.flatMap((child) =>
      Effect.all({ code: Effect.tryPromise(() => child.exited), out: Effect.tryPromise(() => readableStreamToText(child.stdout)) }, { concurrency: 2 }),
    ),
    Effect.map(Option.some),
    Effect.orElseSucceed(() => Option.none()),
  )

const readTextOption = (path: string): Effect.Effect<Option.Option<string>> =>
  Effect.tryPromise(() => file(path).text()).pipe(Effect.option)

const statOption = (path: string) => Effect.tryPromise(() => file(path).stat()).pipe(Effect.option)

const existsBool = (path: string): Effect.Effect<boolean> =>
  Effect.tryPromise(() => file(path).exists()).pipe(Effect.orElseSucceed(() => false))

const bytesOption = (path: string): Effect.Effect<Option.Option<Uint8Array>> =>
  Effect.tryPromise(() => file(path).bytes()).pipe(Effect.option)

/** Unescapes a git config double-quoted value. */
const unescapeGitValue = (raw: string): string => {
  let out = ""
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i)
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw.charAt(i + 1)
      i += 1
      if (next === "n") out += "\n"
      else if (next === "t") out += "\t"
      else if (next === "b") out += "\b"
      else out += next
    } else {
      out += ch
    }
  }
  return out
}

/** Parses one right-hand value from a git config line, stripping unquoted inline comments and outer quotes. */
const parseGitValue = (raw: string): string => {
  const trimmed = raw.trim()
  let out = ""
  let inQuotes = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed.charAt(i)
    if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed.charAt(i + 1)
      i += 1
      if (next === "n") out += "\n"
      else if (next === "t") out += "\t"
      else if (next === "b") out += "\b"
      else out += next
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && (ch === "#" || ch === ";")) break
    out += ch
  }
  return Bool.match(inQuotes, { onTrue: () => unescapeGitValue(trimmed.replace(/^"|"$/g, "")), onFalse: () => out.trim() })
}

export interface BranchConfig {
  readonly purpose?: string
  readonly madeOn?: string
}

/**
 * Extracts `purpose` (`branch.<currentBranch>.description`) and `madeOn` (the branch whose
 * `branch.<branch>.orchestrate-lane` equals `lanePath`) from a `.git/config` file's contents.
 */
export const parseBranchConfig = (configText: string, lanePath: string, currentBranch: Option.Option<string>): BranchConfig => {
  let sectionBranch = Option.none<string>()
  let purpose = Option.none<string>()
  let madeOn = Option.none<string>()
  for (const line of configText.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue
    if (trimmed.startsWith("[")) {
      const match = Option.fromNullishOr(/^\[\s*branch\s+"((?:\\.|[^"\\])*)"\s*\]/.exec(trimmed))
      sectionBranch = Option.flatMap(match, (found) => Option.map(Option.fromUndefinedOr(found[1]), unescapeGitValue))
      continue
    }
    if (Option.isNone(sectionBranch)) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const value = parseGitValue(line.slice(eq + 1))
    if (key === "orchestrate-lane" && value === lanePath) {
      madeOn = Option.some(sectionBranch.value)
    } else if (key === "description" && Option.contains(currentBranch, sectionBranch.value) && value !== "") {
      purpose = Option.some(value)
    }
  }
  return {
    ...Option.match(purpose, { onNone: () => ({}), onSome: (text) => ({ purpose: text }) }),
    ...Option.match(madeOn, { onNone: () => ({}), onSome: (branch) => ({ madeOn: branch }) }),
  }
}

interface GitDirs {
  readonly gitDir: string
  readonly commonDir: string
}

const resolveGitDirs = (lanePath: string): Effect.Effect<Option.Option<GitDirs>> =>
  Effect.gen(function* () {
    const dotGit = `${lanePath}/.git`
    const st = yield* statOption(dotGit)
    if (Option.isNone(st)) return Option.none()
    if (st.value.isDirectory()) return Option.some({ gitDir: dotGit, commonDir: dotGit })
    if (!st.value.isFile()) return Option.none()
    const raw = yield* readTextOption(dotGit)
    const target = Option.filter(Option.map(raw, (t) => t.trim()), (t) => t.startsWith("gitdir:"))
    if (Option.isNone(target)) return Option.none()
    const gitDir = resolveRelative(lanePath, target.value.slice("gitdir:".length).trim())
    const commonRaw = yield* readTextOption(`${gitDir}/commondir`)
    const commonDir = Option.match(Option.filter(Option.map(commonRaw, (t) => t.trim()), (t) => t !== ""), {
      onNone: () => gitDir,
      onSome: (rel) => resolveRelative(gitDir, rel),
    })
    return Option.some({ gitDir, commonDir })
  })

const resolveRefSha = (dirs: GitDirs, ref: string): Effect.Effect<Option.Option<string>> =>
  Effect.gen(function* () {
    const bases = Bool.match(dirs.gitDir === dirs.commonDir, { onTrue: () => [dirs.gitDir], onFalse: () => [dirs.gitDir, dirs.commonDir] })
    for (const base of bases) {
      const loose = yield* readTextOption(`${base}/${ref}`)
      const sha = Option.filter(Option.map(loose, (t) => t.trim()), (t) => FULL_SHA.test(t))
      if (Option.isSome(sha)) return sha
    }
    const packed = yield* readTextOption(`${dirs.commonDir}/packed-refs`)
    if (Option.isNone(packed)) return Option.none()
    const suffix = ` ${ref}`
    for (const line of packed.value.split("\n")) {
      if (line.startsWith("#") || line.startsWith("^") || !line.endsWith(suffix)) continue
      const sha = line.slice(0, line.length - suffix.length).trim()
      if (FULL_SHA.test(sha)) return Option.some(sha)
    }
    return Option.none()
  })

export interface GitMeta {
  readonly git: boolean
  readonly dirs: Option.Option<GitDirs>
  readonly branch?: string
  readonly head: string
  readonly purpose?: string
  readonly madeOn?: string
}

/** Reads a workspace's branch, short head, purpose, and madeOn directly from .git files (zero subprocesses). */
export const readGitMeta = (lanePath: string): Effect.Effect<GitMeta> =>
  Effect.gen(function* () {
    const dirs = yield* resolveGitDirs(lanePath)
    if (Option.isNone(dirs)) return { git: false, dirs, head: "" }
    const [headRawOpt, configOpt] = yield* Effect.all(
      [readTextOption(`${dirs.value.gitDir}/HEAD`), readTextOption(`${dirs.value.commonDir}/config`)],
      { concurrency: 2 },
    )
    const headRaw = Option.getOrElse(Option.map(headRawOpt, (t) => t.trim()), () => "")
    let branch = Option.none<string>()
    let sha = Option.none<string>()
    if (headRaw.startsWith("ref:")) {
      const ref = headRaw.slice("ref:".length).trim()
      if (ref.startsWith("refs/heads/")) branch = Option.some(ref.slice("refs/heads/".length))
      sha = yield* resolveRefSha(dirs.value, ref)
    } else if (FULL_SHA.test(headRaw)) {
      sha = Option.some(headRaw)
    }
    const parsed = parseBranchConfig(Option.getOrElse(configOpt, () => ""), lanePath, branch)
    return {
      git: true,
      dirs,
      ...Option.match(branch, { onNone: () => ({}), onSome: (b) => ({ branch: b }) }),
      head: Option.match(sha, { onNone: () => "", onSome: (full) => full.slice(0, 7) }),
      ...parsed,
    }
  })

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** True when an untracked path in `lanePath` exists identically as a regular file in `basePath`. */
const identicalInBase = (lanePath: string, basePath: string, relPath: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (relPath.endsWith("/")) return false
    const a = `${lanePath}/${relPath}`
    const b = `${basePath}/${relPath}`
    const [sa, sb] = yield* Effect.all([statOption(a), statOption(b)], { concurrency: 2 })
    if (Option.isNone(sa) || Option.isNone(sb)) return false
    if (!sa.value.isFile() || !sb.value.isFile() || sa.value.size !== sb.value.size) return false
    const [ba, bb] = yield* Effect.all([bytesOption(a), bytesOption(b)], { concurrency: 2 })
    if (Option.isNone(ba) || Option.isNone(bb)) return false
    return bytesEqual(ba.value, bb.value)
  })

const countStashes = (dirs: GitDirs): Effect.Effect<number> =>
  Effect.gen(function* () {
    if (!(yield* existsBool(`${dirs.commonDir}/refs/stash`))) return 0
    const log = yield* readTextOption(`${dirs.commonDir}/logs/refs/stash`)
    return Option.match(log, {
      onNone: () => 1,
      onSome: (text) => Math.max(1, text.split("\n").filter((l) => l.trim() !== "").length),
    })
  })

const indexMtime = (dirs: GitDirs): Effect.Effect<number> =>
  Effect.map(statOption(`${dirs.gitDir}/index`), Option.match({ onNone: () => -1, onSome: (st) => st.mtimeMs }))

const formatState = (uncommitted: number, stashes: number, children: number): string => {
  const parts = [
    ...Arr.filter([`${uncommitted} uncommitted`], () => uncommitted > 0),
    ...Arr.filter([`${stashes} stashed`], () => stashes > 0),
    ...Arr.filter([`${children} workspace(s) of its own`], () => children > 0),
  ]
  return Bool.match(parts.length === 0, { onTrue: () => "clean", onFalse: () => parts.join(", ") })
}

const readWorkingState = (lanePath: string, basePath: string, dirs: GitDirs, children: number): Effect.Effect<string> =>
  Effect.gen(function* () {
    const [ran, stashes] = yield* Effect.all(
      [
        runCmd(["git", "-C", lanePath, "--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--", ".", ":(exclude).rift"], lanePath),
        countStashes(dirs),
      ],
      { concurrency: 2 },
    )
    if (Option.isNone(ran) || ran.value.code !== 0) return formatState(0, stashes, children)
    const lines = ran.value.out.split("\n").filter((line) => line !== "")
    let uncommitted = 0
    for (const line of lines) {
      if (line.startsWith("?? ")) {
        const rel = line.slice(3).replace(/^"|"$/g, "")
        if (yield* identicalInBase(lanePath, basePath, rel)) continue
      }
      uncommitted += 1
    }
    return formatState(uncommitted, stashes, children)
  })

const physicalDir = (directory: string): Effect.Effect<string> =>
  Effect.map(
    runCmd(["pwd", "-P"], directory),
    Option.match({
      onNone: () => directory,
      onSome: (r) => Bool.match(r.code === 0 && r.out.trim() !== "", { onTrue: () => r.out.trim(), onFalse: () => directory }),
    }),
  )

const byPath: Order.Order<Rec> = Order.mapInput(Order.String, (rec: Rec) => rec.path)

interface BasesCache {
  readonly at: number
  readonly bases: ReadonlyArray<string>
}

interface StateCacheEntry {
  readonly head: string
  readonly indexMtimeMs: number
  readonly children: number
  readonly state: string
  readonly at: number
}

export const layer = Layer.sync(LaneReader, () => {
  const workrift = Option.isSome(Option.fromNullishOr(which("workrift")))
  const workBin = Option.fromNullishOr(which("work"))
  let basesCache = Option.none<BasesCache>()
  const stateCache = new Map<string, StateCacheEntry>()

  const readBases = Effect.gen(function* () {
    if (Option.isNone(workBin)) return Option.none<ReadonlyArray<string>>()
    const now = yield* Clock.currentTimeMillis
    const fresh = Option.filter(basesCache, (cached) => now - cached.at < BASES_TTL_MS)
    if (Option.isSome(fresh)) return Option.some(fresh.value.bases)
    const ran = yield* runCmd([workBin.value, "--json", "bases"], "/")
    if (Option.isNone(ran) || ran.value.code !== 0) return Option.none<ReadonlyArray<string>>()
    const decoded = Schema.decodeUnknownOption(Bases)(ran.value.out.trim())
    if (Option.isSome(decoded)) basesCache = Option.some({ at: now, bases: decoded.value })
    return decoded
  })

  const matchSource = (dir: string, bases: ReadonlyArray<string>): Option.Option<string> =>
    Option.orElse(laidOutBase(bases, dir), () =>
      Option.orElse(Arr.findFirst(bases, (b) => b === dir), () =>
        Arr.head([...bases].filter((b) => holds(b, dir)).sort((a, b) => b.length - a.length)),
      ),
    )

  const resolveSource = (directory: string, bases: ReadonlyArray<string>): Effect.Effect<Option.Option<string>> =>
    Option.match(matchSource(directory, bases), {
      onSome: (found) => Effect.succeed(Option.some(found)),
      onNone: () => Effect.map(physicalDir(directory), (real) => matchSource(real, bases)),
    })

  const inspectOne = (rec: Rec, sourcePath: string, childCounts: ReadonlyMap<string, number>, includeState: boolean, inspectUnits: ReadonlyArray<string>, now: number) =>
    Effect.gen(function* () {
      const meta = yield* readGitMeta(rec.path)
      const head = yield* Bool.match(meta.git && meta.head === "", {
        onFalse: () => Effect.succeed(meta.head),
        onTrue: () =>
          Effect.map(
            runCmd(["git", "-C", rec.path, "rev-parse", "--short=7", "HEAD"], rec.path),
            Option.match({
              onNone: () => "(no commits)",
              onSome: (r) => Bool.match(r.code === 0 && r.out.trim() !== "", { onTrue: () => r.out.trim(), onFalse: () => "(no commits)" }),
            }),
          ),
      })
      const baseLane: Lane = {
        path: rec.path,
        ...Option.match(Option.fromUndefinedOr(meta.branch), { onNone: () => ({}), onSome: (b) => ({ branch: b }) }),
        head,
        state: Bool.match(meta.git, { onTrue: () => "clean", onFalse: () => "not a Git checkout" }),
        ...Option.match(Option.fromUndefinedOr(meta.purpose), { onNone: () => ({}), onSome: (p) => ({ purpose: p }) }),
        ...Option.match(Option.fromUndefinedOr(meta.madeOn), { onNone: () => ({}), onSome: (m) => ({ madeOn: m }) }),
      }
      const mustFresh = inspectUnits.some((unit) => isLaneOf(unit, baseLane, false))
      if ((!includeState && !mustFresh) || !meta.git || Option.isNone(meta.dirs) || isInternal(baseLane)) {
        return baseLane
      }
      const children = Option.getOrElse(Option.fromUndefinedOr(childCounts.get(rec.path)), () => 0)
      const idxMtime = yield* indexMtime(meta.dirs.value)
      const cached = Option.filter(
        Option.fromUndefinedOr(stateCache.get(rec.path)),
        (entry) => !mustFresh && entry.head === head && entry.indexMtimeMs === idxMtime && entry.children === children && now - entry.at < STATE_TTL_MS,
      )
      if (Option.isSome(cached)) return { ...baseLane, state: cached.value.state }
      const state = yield* readWorkingState(rec.path, sourcePath, meta.dirs.value, children)
      stateCache.set(rec.path, { head, indexMtimeMs: idxMtime, children, state, at: now })
      return { ...baseLane, state }
    })

  return LaneReader.of({
    listFast: Effect.fn("LaneReader.listFast")(function* (directory: string, options: FastLaneOptions): Effect.fn.Return<Option.Option<FastLaneListing>> {
      if (workrift || Option.isNone(workBin)) return Option.none()
      const bases = yield* readBases
      if (Option.isNone(bases)) return Option.none()
      const source = yield* resolveSource(directory, bases.value)
      if (Option.isNone(source)) return Option.none()

      const ran = yield* runCmd([workBin.value, "--json", "list"], source.value, Option.some({ WORK_BASE: source.value }))
      if (Option.isNone(ran) || ran.value.code !== 0) return Option.none()
      const records = Schema.decodeUnknownOption(Records)(ran.value.out.trim())
      if (Option.isNone(records)) return Option.none()

      const live = records.value.filter((rec) => rec.state._tag !== "Trashed")
      const childCounts = new Map<string, number>()
      for (const rec of live) childCounts.set(rec.parent, Option.getOrElse(Option.fromUndefinedOr(childCounts.get(rec.parent)), () => 0) + 1)

      const made = Arr.sort(live.filter((rec) => isMade(rec) && rec.parent === source.value), byPath)
      const includeState = options.includeState === true
      const inspectUnits = Option.getOrElse(Option.fromUndefinedOr(options.inspectUnits), () => [])
      const now = yield* Clock.currentTimeMillis
      const rifts = yield* Effect.forEach(made, (rec) => inspectOne(rec, source.value, childCounts, includeState, inspectUnits, now), { concurrency: 8 })
      return Option.some<FastLaneListing>({ source: source.value, workrift: false, rifts })
    }),
  })
})

/** No-op fallback layer (returns Option.none() so callers use RIFT_RPC.list). */
export const fallbackLayer = Layer.succeed(LaneReader, LaneReader.of({ listFast: () => Effect.succeedNone }))
