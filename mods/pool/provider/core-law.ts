/**
 * `bun mods/pool/provider/core-law.ts [--list] [path…]`: the core names no provider.
 *
 * No source file under mods/pool or cmd/pool, outside a provider's own folder,
 * names a provider, one of its products or one of its models, in its text or
 * in its own path (counted as line 0): the pool reads a
 * provider only through its Layer (service.ts), so a new provider is a folder
 * and never an edit to pacing, holds, status, alerts, push or the server. Exit 0
 * when nothing does, 1 with the count per file. With paths (files or folders,
 * from the repository's root) it holds only those: a unit's own red command.
 *
 * In scope: every `.ts` file under ROOTS but tests and their fixtures
 * (`*.test.ts`, `*.fixture.ts`, `fixtures/`, `laws.ts`, `*-laws.ts`), which
 * state behaviour in a provider's own words. Out of scope: a provider's folder
 * (PROVIDER_FOLDERS, under either root), the one registry that lists the
 * providers' Layers (REGISTRY), and this file, which must spell the names.
 * A new provider adds its folder to PROVIDER_FOLDERS and its names to NAMES.
 *
 * The one import of provider data the core may make is the catalog (CATALOG):
 * `import { PROVIDERS } from "./provider/catalog.ts"`. It names no provider:
 * the path spells none, and what it gives is every provider's data in the
 * domain's shapes (domain.ts `Provider`, `Defaults`, the wire's tables), a list
 * the core reads by field and never by a provider's name, and never a Layer or
 * a function of a provider. It exists for the core's pure functions whose
 * callers hold no service (a model's family, a kind's label, the wire's
 * contract); code that runs in the pool's Layer reads `Providers`. So that the
 * import can carry nothing else, the law also holds (IMPORTS, counted with the
 * names): the catalog imports only the domain and each provider folder's
 * `data.ts`; a `data.ts` imports only the domain; and no module the domain
 * itself imports may import the catalog (a cycle: the catalog's data is built
 * with the domain).
 *
 * The composition root has one list of its own, of each provider's host side
 * (HOSTS, service.ts `Host`): out of the names' scope as the registry is, and
 * importing only each provider folder's `host.ts` beside the pool's packages,
 * so the server and the owner's commands read providers from it and name none.
 *
 * The import fence (ROOT_IMPORTS and OUTSIDE, counted with the names, so the gate holds it at
 * zero): a file at the pool's root (`mods/pool/*.ts`, tests too) reaches into
 * the pool's folders by exactly three imports, `./provider/catalog.ts`,
 * `./provider/domain.ts` and `./provider/service.ts`: never a provider's
 * folder, a store or a host adapter, by a relative path or by the pool's own
 * package name. And a package outside the pool imports of a provider's folder
 * only what OUTSIDE lists for it: the auth plugin reads one provider's limit
 * and grant rule, nothing else. The lint configuration says the same of the
 * root's imports; this is the law, so the rule cannot be loosened there alone.
 *
 * `--retired`: what the core still holds of the time before the provider
 * seam, each with the row that removes it (RETIRED). Exit 0 when none is
 * left, 1 with each by file and line.
 *
 * `--owed`: the laws a row still owes (OWED): a suite of laws.ts that the
 * live code's own test must run before its row is done. Exit 0 when every
 * one runs, 1 with each by file and row.
 *
 * `--caps`: nothing writes how many may run. How many starts an account
 * admits is a function of where its window stands and its pace line
 * (worth.ts `widthOf`), for every provider, so no source file under CAP_ROOTS
 * (the pool, its root, and the agent that asks the pool to start workers; a
 * provider's own folder included) declares a count of workers, agents or
 * starts as a constant (`capsIn`). A time (`…_MS`) is no count. One number is
 * no cap and is told from one by who reads it: `Admission.unrated`, how many
 * starts an account admits while a start's worth is not known, is a field of a
 * provider's data that worth.ts `widthOf` alone reads, in the one case that
 * has nothing to divide by; any other file that reads it would be bounding
 * starts by a number, so that read is counted as a cap (`unratedReadsIn`).
 * Exit 0 when none does, 1 with each by file and line.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, Data, Effect, Exit, FileSystem, Match, Option, Order, Path, type PlatformError as Platform } from "effect"

type PlatformError = Platform.PlatformError

export const ROOTS = ["mods/pool", "cmd/pool"] as const
/** A provider's own folder, under either root: the only place its name may stand. */
export const PROVIDER_FOLDERS = ["anthropic", "chatgpt", "antigravity", "go"] as const
export const REGISTRY = "mods/pool/provider/registry.ts"
export const SELF = "mods/pool/provider/core-law.ts"
/** The one module that joins every provider's data: the only provider data a core file may import. */
export const CATALOG = "mods/pool/provider/catalog.ts"
export const DOMAIN = "mods/pool/provider/domain.ts"
/** A provider's data in its own folder: all the catalog may read of it. */
export const DATA = "data.ts"
const FOLDERS_ROOT = "mods/pool"
/** The composition root's one list of the providers' host sides. */
export const HOSTS = "cmd/pool/hosts.ts"
/** A provider's host side in its own folder under the root: all the list may read of it. */
export const HOST = "host.ts"

/**
 * The names, each a run of words as an identifier or prose spells it, whatever
 * its case or joint (`OpenAI`, `open_ai`, `OPENAI`): providers, their products
 * and their model families.
 */
export const NAMES: ReadonlyArray<ReadonlyArray<string>> = [
  ["anthropic"], ["claude"], ["fable"], ["opus"], ["sonnet"], ["haiku"],
  ["openai"], ["open", "ai"], ["chatgpt"], ["codex"], ["gpt"],
  ["antigravity"], ["agy"], ["gemini"], ["google"],
  ["opencode", "go"], ["open", "code", "go"],
]

/**
 * The fourth provider's folder is an English word, so alone it is no name. It
 * is one as an identifier's first word (`goMeters`, `GoAdmission`,
 * `GO_INTEGRATION`, `go-meters`), as a whole string (`"go"`), and as a folder of
 * an import (`./go/usage.ts`).
 */
export const SHORT_NAME = /\bgo(?=[A-Z_-])|\bGo(?=[A-Z])|\bGO_|"go"|\/go\//g

export interface Violation {
  readonly line: number
  readonly name: string
}

interface Word {
  readonly text: string
  readonly start: number
  readonly end: number
}

const wordsOf = (line: string): ReadonlyArray<Word> =>
  [...line.matchAll(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g)].map((found) => ({ text: found[0].toLowerCase(), start: found.index, end: found.index + found[0].length }))

/** Whether `name` stands at `words[at]`: its words in a row, joined by nothing, a hyphen, an underscore or a space. */
const standsAt = (line: string, words: ReadonlyArray<Word>, at: number, name: ReadonlyArray<string>): boolean =>
  name.every((part, offset) =>
    Option.match(Option.fromUndefinedOr(words[at + offset]), {
      onNone: () => false,
      onSome: (word) =>
        word.text === part &&
        Option.match(Option.liftPredicate(offset, (index) => index > 0), {
          onNone: () => true,
          onSome: (index) => /^[-_ ]?$/.test(line.slice(Option.getOrThrow(Option.fromUndefinedOr(words[at + index - 1])).end, word.start)),
        }),
    }),
  )

/** The provider names one line holds, in the order they stand. */
export const namesIn = (line: string): ReadonlyArray<string> => {
  const words = wordsOf(line)
  const long = words.flatMap((word, at) =>
    Arr.take(NAMES.filter((name) => standsAt(line, words, at, name)), 1).map((name) => ({ at: word.start, name: name.join(" ") })),
  )
  const short = [...line.matchAll(SHORT_NAME)].map((found) => ({ at: found.index, name: found[0] }))
  return Arr.sort([...long, ...short], Order.mapInput(Order.Number, (each: { readonly at: number }) => each.at)).map((each) => each.name)
}

/** The modules a file's text imports, as it spells them, by line. */
export const importsOf = (text: string): ReadonlyArray<{ readonly line: number; readonly module: string }> =>
  text.split("\n").flatMap((line, index) =>
    [...line.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/g)].flatMap((found) =>
      Option.toArray(Option.orElse(Option.fromUndefinedOr(found[1]), () => Option.fromUndefinedOr(found[2]))).map((module) => ({ line: index + 1, module })),
    ),
  )

const dataOf = (folder: string) => `${FOLDERS_ROOT}/${folder}/${DATA}`

/** Whether the import rule holds the file: the catalog, a provider's data, or the root's list of host sides. */
export const ruled = (file: string): boolean => file === CATALOG || file === HOSTS || PROVIDER_FOLDERS.some((folder) => file === dataOf(folder))

/** What the catalog and a provider's data may import: a list, so the catalog can carry data and nothing else. */
const allowed = (file: string): ReadonlyArray<string> =>
  Match.value(file).pipe(
    Match.when(CATALOG, () => ["effect", "./domain.ts", ...PROVIDER_FOLDERS.map((folder) => `../${folder}/${DATA}`)]),
    Match.when(HOSTS, () => ["effect", "@dotfiles/opencode-pool/provider/domain", "@dotfiles/opencode-pool/provider/service", "@dotfiles/opencode-pool/provider/catalog", "./host.ts", ...PROVIDER_FOLDERS.map((folder) => `./${folder}/${HOST}`)]),
    Match.orElse(() => ["effect", "../provider/domain.ts"]),
  )

/** The imports of the catalog or of a provider's data that are not the ones it may make. Nothing for any other file. */
export const importFlaws = (file: string, text: string): ReadonlyArray<Violation> =>
  Option.match(Option.liftPredicate(file, ruled), {
    onNone: () => [],
    onSome: (held) => importsOf(text).filter((each) => !allowed(held).includes(each.module)).map((each) => ({ line: each.line, name: `import ${each.module}` })),
  })

/** Every provider name a file's text holds, by line. */
export const violationsOf = (text: string): ReadonlyArray<Violation> =>
  text.split("\n").flatMap((line, index) => namesIn(line).map((name) => ({ line: index + 1, name })))

const TEST = /(\.test\.ts|\.fixture\.ts|(^|\/|-)laws\.ts)$|(^|\/)fixtures\//

/** Whether the law holds the file at `file` (from the repository's root). */
export const inScope = (file: string): boolean =>
  file.endsWith(".ts") &&
  !file.includes("node_modules/") &&
  !TEST.test(file) &&
  file !== REGISTRY &&
  file !== CATALOG &&
  file !== HOSTS &&
  file !== SELF &&
  ROOTS.some((root) => file.startsWith(`${root}/`)) &&
  !ROOTS.some((root) => PROVIDER_FOLDERS.some((folder) => file.startsWith(`${root}/${folder}/`)))

/** The only imports a file at the pool's root makes into the pool's folders. */
export const ROOT_IMPORTS = ["./provider/catalog.ts", "./provider/domain.ts", "./provider/service.ts"] as const
const POOL_PACKAGE = "@dotfiles/opencode-pool/"
/** What a package outside the pool may import of a provider's folder, by the pool's package name: every other import of one is a flaw. */
export const OUTSIDE: ReadonlyArray<{ readonly folder: string; readonly may: ReadonlyArray<string> }> = [
  { folder: "mods/anthropic-auth", may: ["anthropic/limit", "anthropic/grant"] },
  { folder: "mods/acp-agent", may: ["antigravity/wiring"] },
]

const atRoot = (file: string): boolean => /^mods\/pool\/[^/]+\.ts$/.test(file)
const outsideOf = (file: string): Option.Option<ReadonlyArray<string>> =>
  Option.map(Arr.findFirst(OUTSIDE, (each) => file.startsWith(`${each.folder}/`) && file.endsWith(".ts") && !file.includes("node_modules/")), (each) => each.may)

/** Whether the import fence holds the file: a file at the pool's root, or a file of a package OUTSIDE names. */
export const fenced = (file: string): boolean => atRoot(file) || Option.isSome(outsideOf(file))

const intoFolder = (module: string): boolean => /^\.\/[^/]+\//.test(module) || (module.startsWith(POOL_PACKAGE) && module.slice(POOL_PACKAGE.length).includes("/"))

/** The imports of a fenced file that cross the fence. Nothing for any other file. */
export const fenceFlaws = (file: string, text: string): ReadonlyArray<Violation> => {
  const root = importsOf(text).filter((each) => atRoot(file) && intoFolder(each.module) && !ROOT_IMPORTS.some((allowed) => allowed === each.module))
  const outside = Option.match(outsideOf(file), {
    onNone: () => [],
    onSome: (allowed) =>
      importsOf(text).filter((each) => each.module.startsWith(POOL_PACKAGE) && PROVIDER_FOLDERS.some((folder) => each.module.startsWith(`${POOL_PACKAGE}${folder}/`)) && !allowed.some((path) => each.module === `${POOL_PACKAGE}${path}`)),
  })
  return [...root, ...outside].map((each) => ({ line: each.line, name: `import ${each.module} (across the fence)` }))
}

/**
 * What the tree still holds that goes: of the time before the provider seam,
 * and of a plan that probes showed wrong (a second form of a fact the pool
 * already keeps in stored form). Where it stands, how it is spelled, and the
 * row that removes it. What STAYS the host's seam is not here (r8): the root's
 * `Side.meter`, `Side.stores`, `Side.refusal` and the host Logins'
 * `sources` and `refreshes`.
 */
export const RETIRED: ReadonlyArray<{ readonly what: string; readonly row: string; readonly file: Option.Option<string>; readonly pattern: RegExp }> = [
  { what: "the pool marks a sign-in (markSignIn): the pool tells the host by one rule (signInTeller)", row: "7b", file: Option.none(), pattern: /\bmarkSignIn\b/ },
  { what: "which spends a window counts is domain.ts countedBy, once: nothing else compares a spend's family with a window's model", row: "WB", file: Option.none(), pattern: /\.family === model\b/ },
  { what: "a provider maps none of its windows to a family itself: its data declares its quota groups (Models.groups) and Worth counts by them", row: "W4", file: Option.none(), pattern: /\bGEMINI_FAMILY\b/ },
  { what: "a provider that asks widthOf gives it its own data, so its account admits what its data says while a start's worth is not known (the owner's word, base sixteen)", row: "WC", file: Option.some("mods/pool/antigravity/logins.ts"), pattern: /\bwidthOf\([^()]*, startOf\([^()]*\)\)/ },
  { what: "ResetProvider: a reset policy's stored key is ResetKey, and no provider's id", row: "8a", file: Option.none(), pattern: /\bResetProvider\b/ },
  { what: "Side.flags: a sign-in's flags are its `SignIn.flags`", row: "8a", file: Option.some("cmd/pool/host.ts"), pattern: /^\s*readonly flags\?:/ },
  { what: "Side.options: a provider's option schema is the catalog's, under its id", row: "8a", file: Option.some("cmd/pool/host.ts"), pattern: /^\s*readonly options\?:/ },
  { what: "a usage is never turned back into a reading: provider/quota.ts (Quota over the Layers) is never wired and goes", row: "9a", file: Option.some("mods/pool/provider/quota.ts"), pattern: /\btoReading\(/ },
  { what: "the model's Logins is the host's: provider/logins.ts (Logins over the Layers) is never wired and goes", row: "9a", file: Option.some("mods/pool/provider/logins.ts"), pattern: /^export const layer\b/ },
  { what: "a Usage is a view of a reading, one way: adapt.ts toReading goes", row: "9a", file: Option.some("mods/pool/provider/adapt.ts"), pattern: /^export const toReading\b/ },
  { what: "a response's usage has one way in, the meter's reading in stored form: a Layer's own `observe` and the queue it merges go", row: "9a", file: Option.none(), pattern: /Stream\.merge\(inner\.observed\b/ },
  { what: "a login store's status is the host Logins' (sources, refreshes): the model reads no Layer's `stores`", row: "9b", file: Option.some("mods/pool/model.ts"), pattern: /\bservice\.stores\b/ },
  { what: "a login store's status is the host Logins': the Claude Layer's `stores` view goes", row: "9b", file: Option.some("mods/pool/anthropic/provider.ts"), pattern: /^\s*stores: \{/ },
]

/** What a file's text still holds of RETIRED, by line. */
export const retiredIn = (file: string, text: string): ReadonlyArray<Violation & { readonly row: string }> =>
  text.split("\n").flatMap((line, index) =>
    RETIRED.flatMap((each) => Option.toArray(Option.liftPredicate({ line: index + 1, name: each.what, row: each.row }, () => Option.match(each.file, { onNone: () => true, onSome: (only) => only === file }) && each.pattern.test(line)))),
  )

/**
 * The laws a row owes: a suite of laws.ts that must run over the live code,
 * in the test file named, before its row is done. A row done keeps its line:
 * the law must go on running. `row: "rule"` is an owner's rule no row may
 * undo, held by the test it names. `needle` is how the file
 * shows it runs the suite (the call, or the probe member only a live probe has).
 */
export const OWED: ReadonlyArray<{ readonly law: string; readonly row: string; readonly file: string; readonly needle: string }> = [
  { law: "signInCarryLaws over the pool's own model and its host's status: the host shows a login that needs a sign-in", row: "7b", file: "mods/pool/memory/sign-in.test.ts", needle: "signInCarryLaws(" },
  { law: "the pool tells the host by the one rule (signInTeller in the model)", row: "7b", file: "mods/pool/model.ts", needle: "signInTeller" },
  { law: "the host's sign-in status is OpenCode's connection status (SignInStatus over it)", row: "7b", file: "mods/pool/opencode/sign-in-status.ts", needle: "SignInStatus" },
  { law: "signInLimitLaws on the Claude Layer", row: "7a", file: "mods/pool/anthropic/provider.test.ts", needle: "signInLimitLaws(" },
  { law: "signInLimitLaws on the ChatGPT Layer", row: "7a", file: "mods/pool/chatgpt/provider.test.ts", needle: "signInLimitLaws(" },
  { law: "signInLimitLaws on the OpenCode Go Layer", row: "7a", file: "mods/pool/go/provider.test.ts", needle: "signInLimitLaws(" },
  { law: "the shared mark is the Claude Layer's (sign-in.ts marking)", row: "7a", file: "mods/pool/anthropic/provider.ts", needle: "provider/sign-in.ts" },
  { law: "the shared mark is the ChatGPT Layer's (sign-in.ts marking)", row: "7a", file: "mods/pool/chatgpt/provider.ts", needle: "provider/sign-in.ts" },
  { law: "the shared mark is the OpenCode Go Layer's (sign-in.ts marking)", row: "7a", file: "mods/pool/go/provider.ts", needle: "provider/sign-in.ts" },
  { law: "owner's rule (q339), which no row may undo: a login whose last usage read failed keeps sending on its last reported limits, at any age; Worth never holds it", row: "rule", file: "mods/pool/worth-pace.test.ts", needle: "a login whose last usage read failed sends on its last reported limits as it did, however old its reading" },
  { law: "forecastLaws over the live pace: every fresh decision that moves between today's launch forecast and Worth's is on a judged list, before the limit tally's learner goes", row: "W9", file: "mods/pool/memory/worth-forecast.test.ts", needle: "forecastLaws(" },
  { law: "owner's word (base sixteen): while a start's worth is unknown an agy login under its line admits sixteen starts, between usage reads too, and none on any other hold", row: "WC", file: "mods/pool/antigravity/logins.test.ts", needle: "owner's word (base sixteen): while a start's worth is unknown a login under its line admits sixteen starts, between reads too, and none on any other hold" },
  { law: "optionLaws over the catalog's option table", row: "8a", file: "mods/pool/provider/catalog.test.ts", needle: "optionLaws(" },
  { law: "one reader of when a Claude limit ends (limit.ts untilOf), read by the auth plugin too", row: "8d", file: "mods/anthropic-auth/quota.ts", needle: "untilOf" },
]

/** The owed laws a tree does not run yet: `text` gives a file's text, none when it is not there. */
export const owedIn = (text: (file: string) => Option.Option<string>): ReadonlyArray<{ readonly law: string; readonly row: string; readonly file: string }> =>
  OWED.flatMap((each) => Option.toArray(Option.liftPredicate({ law: each.law, row: each.row, file: each.file }, () => !Option.exists(text(each.file), (found) => found.includes(each.needle)))))

class CoreOwesLaws extends Data.TaggedError("CoreOwesLaws")<{ readonly count: number }> {}

class CoreHoldsRetired extends Data.TaggedError("CoreHoldsRetired")<{ readonly count: number }> {}

/** Every root the caps rule holds: the names' roots, and the agent whose workers the pool admits. */
export const CAP_ROOTS = [...ROOTS, "mods/acp-agent"] as const

const CAP_NAME = /^\s*(?:export\s+)?const\s+((?:[A-Z0-9]+_)*(?:CAPS?|(?:MAX|LIMIT)_(?:WORKERS|AGENTS|STARTS|RUNNING)))\b/

/** The count constants a file's text declares, by line: a constant named a cap, or a most of workers, agents, starts or running. */
export const capsIn = (text: string): ReadonlyArray<Violation> =>
  text.split("\n").flatMap((line, index) => Option.toArray(Option.flatMap(Option.fromNullishOr(CAP_NAME.exec(line)), (found) => Option.fromUndefinedOr(found[1]))).map((name) => ({ line: index + 1, name })))

/** The one file that may read a provider's `admission.unrated`: `widthOf` is there. */
export const UNRATED_READER = "mods/pool/provider/worth.ts"

const UNRATED_READ = /\.unrated\b/
const COMMENT = /^\s*(?:\/\/|\/?\*)/

/** The lines of a file, other than `widthOf`'s, that read a provider's `unrated` themselves: each would use the number as a cap. A comment reads nothing. */
export const unratedReadsIn = (file: string, text: string): ReadonlyArray<Violation> =>
  text.split("\n").flatMap((line, index) => Option.toArray(Option.liftPredicate({ line: index + 1, name: "reads admission.unrated (widthOf alone may: read elsewhere it is a cap)" }, () => file !== UNRATED_READER && UNRATED_READ.test(line) && !COMMENT.test(line))))

/** Whether the caps rule holds the file: every source file under CAP_ROOTS, a provider's folder included; no test, no fixture, not this file. */
export const capScope = (file: string): boolean =>
  file.endsWith(".ts") && !file.includes("node_modules/") && !TEST.test(file) && file !== SELF && CAP_ROOTS.some((root) => file.startsWith(`${root}/`))

class CoreHoldsCap extends Data.TaggedError("CoreHoldsCap")<{ readonly count: number }> {}

class CoreNamesProvider extends Data.TaggedError("CoreNamesProvider")<{ readonly count: number }> {}

/** The files under `target` (from `root`), or `target` itself when it is a file: no installed package is walked. */
const filesUnder = (root: string, target: string): Effect.Effect<ReadonlyArray<string>, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const whole = path.join(root, target)
    if ((yield* fs.stat(whole)).type !== "Directory") return [target]
    const entries = (yield* fs.readDirectory(whole)).filter((entry) => entry !== "node_modules")
    return (yield* Effect.forEach(entries, (entry) => filesUnder(root, path.join(target, entry)), { concurrency: 8 })).flat()
  })

const relative = (module: string) => module.startsWith(".")

/** The files `from` reaches by its relative imports, itself included: none when it is not there. */
const reach = (root: string, from: string): Effect.Effect<ReadonlyArray<string>, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const walk = (seen: ReadonlyArray<string>, file: string): Effect.Effect<ReadonlyArray<string>, PlatformError> =>
      Effect.gen(function* () {
        if (seen.includes(file) || !(yield* fs.exists(path.join(root, file)))) return seen
        const next = importsOf(yield* fs.readFileString(path.join(root, file))).filter((each) => relative(each.module)).map((each) => path.join(path.dirname(file), each.module))
        return yield* Effect.reduce(next, (): ReadonlyArray<string> => [...seen, file], walk)
      })
    return yield* walk([], from)
  })

/** A file the domain reaches that imports the catalog: the cycle the catalog may not close. */
const cycleFlaws = (path: Path.Path, file: string, text: string): ReadonlyArray<Violation> =>
  importsOf(text).filter((each) => relative(each.module) && path.join(path.dirname(file), each.module) === CATALOG).map((each) => ({ line: each.line, name: `import ${each.module} (the domain imports this file)` }))

export const program = (root: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const list = args.includes("--list")
    const asked = args.filter((arg) => !arg.startsWith("--"))
    const targets = Option.getOrElse(Option.liftPredicate(asked, (paths) => paths.length > 0), (): ReadonlyArray<string> => ROOTS)
    const beyond = yield* Effect.filter(Option.match(Option.liftPredicate(asked, (paths) => paths.length === 0), { onNone: (): ReadonlyArray<string> => [], onSome: () => OUTSIDE.map((each) => each.folder) }), (target) => fs.exists(path.join(root, target)))
    const files = Arr.sort(Arr.dedupe((yield* Effect.forEach([...targets, ...beyond], (target) => filesUnder(root, target))).flat().filter((file) => inScope(file) || ruled(file) || fenced(file))), Order.String)
    const reached = yield* reach(root, DOMAIN)
    const found = yield* Effect.forEach(files, (file) => Effect.map(fs.readFileString(path.join(root, file)), (text) => ({
      file,
      violations: [
        ...fenceFlaws(file, text),
        ...Option.match(Option.liftPredicate(file, ruled), {
          onSome: (held) => importFlaws(held, text),
          onNone: () =>
            Option.match(Option.liftPredicate(file, inScope), {
              onNone: () => [],
              onSome: (core) => [...namesIn(core).map((name) => ({ line: 0, name })), ...violationsOf(text), ...Option.match(Option.liftPredicate(core, (each) => reached.includes(each)), { onNone: () => [], onSome: (each) => cycleFlaws(path, each, text) })],
            }),
        }),
      ],
    })))
    const red = Arr.sort(found.filter((each) => each.violations.length > 0), Order.flip(Order.mapInput(Order.Number, (each: { readonly violations: ReadonlyArray<Violation> }) => each.violations.length)))
    const count = red.reduce((sum, each) => sum + each.violations.length, 0)
    for (const each of red) {
      yield* Console.log(`${String(each.violations.length).padStart(5)}  ${each.file}`)
      if (list) yield* Console.log(each.violations.map((violation) => `         ${each.file}:${violation.line}  ${violation.name}`).join("\n"))
    }
    yield* Console.log(`core-law: ${count} provider names in ${red.length} of ${files.length} core files`)
    if (count > 0) return yield* new CoreNamesProvider({ count })
  })

export const retiredProgram = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const present = yield* Effect.filter(ROOTS, (target) => fs.exists(path.join(root, target)))
    const files = Arr.sort(Arr.dedupe((yield* Effect.forEach(present, (target) => filesUnder(root, target))).flat().filter((file) => file.endsWith(".ts") && !file.includes("node_modules/") && file !== SELF && file !== "mods/pool/provider/core-law.test.ts")), Order.String)
    const found = (yield* Effect.forEach(files, (file) => Effect.map(fs.readFileString(path.join(root, file)), (text) => retiredIn(file, text).map((violation) => ({ file, ...violation }))))).flat()
    for (const each of found) yield* Console.log(`  ${each.file}:${each.line}  row ${each.row}: ${each.name}`)
    yield* Console.log(`core-law: ${found.length} retired holds in ${Arr.dedupe(found.map((each) => each.file)).length} of ${files.length} files`)
    if (found.length > 0) return yield* new CoreHoldsRetired({ count: found.length })
  })

export const owedProgram = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const texts = yield* Effect.forEach(Arr.dedupe(OWED.map((each) => each.file)), (file) =>
      Effect.map(Effect.option(fs.readFileString(path.join(root, file))), (text) => ({ file, text })),
    )
    const found = owedIn((file) => Option.flatMap(Arr.findFirst(texts, (each) => each.file === file), (each) => each.text))
    for (const each of found) yield* Console.log(`  ${each.file}  row ${each.row}: ${each.law}`)
    yield* Console.log(`core-law: ${found.length} of ${OWED.length} owed laws not run yet`)
    if (found.length > 0) return yield* new CoreOwesLaws({ count: found.length })
  })

export const capsProgram = (root: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const asked = args.filter((arg) => !arg.startsWith("--"))
    const targets = Option.getOrElse(Option.liftPredicate(asked, (paths) => paths.length > 0), (): ReadonlyArray<string> => CAP_ROOTS)
    const present = yield* Effect.filter(targets, (target) => fs.exists(path.join(root, target)))
    const files = Arr.sort(Arr.dedupe((yield* Effect.forEach(present, (target) => filesUnder(root, target))).flat().filter(capScope)), Order.String)
    const found = (yield* Effect.forEach(files, (file) => Effect.map(fs.readFileString(path.join(root, file)), (text) => [...capsIn(text), ...unratedReadsIn(file, text)].map((violation) => ({ file, ...violation }))))).flat()
    for (const each of found) yield* Console.log(`  ${each.file}:${each.line}  ${each.name}`)
    yield* Console.log(`core-law: ${found.length} count constants in ${files.length} files`)
    if (found.length > 0) return yield* new CoreHoldsCap({ count: found.length })
  })

if (import.meta.main)
  BunRuntime.runMain(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), "../../..")
      const args = Bun.argv.slice(2)
      if (args.includes("--retired")) return yield* retiredProgram(root)
      if (args.includes("--owed")) return yield* owedProgram(root)
      return yield* Option.match(Option.liftPredicate(args, (given) => given.includes("--caps")), { onNone: () => program(root, args), onSome: (given) => capsProgram(root, given) })
    }).pipe(Effect.provide(BunServices.layer)),
    { disableErrorReporting: true, teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: () => 0, onFailure: () => 1 })) },
  )
