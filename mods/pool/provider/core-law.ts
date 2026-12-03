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
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, Data, Effect, Exit, FileSystem, Option, Order, Path, type PlatformError as Platform } from "effect"

type PlatformError = Platform.PlatformError

export const ROOTS = ["mods/pool", "cmd/pool"] as const
/** A provider's own folder, under either root: the only place its name may stand. */
export const PROVIDER_FOLDERS = ["anthropic", "chatgpt", "antigravity", "go"] as const
export const REGISTRY = "mods/pool/provider/registry.ts"
export const SELF = "mods/pool/provider/core-law.ts"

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
  file !== SELF &&
  ROOTS.some((root) => file.startsWith(`${root}/`)) &&
  !ROOTS.some((root) => PROVIDER_FOLDERS.some((folder) => file.startsWith(`${root}/${folder}/`)))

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

export const program = (root: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const list = args.includes("--list")
    const asked = args.filter((arg) => !arg.startsWith("--"))
    const targets = Option.getOrElse(Option.liftPredicate(asked, (paths) => paths.length > 0), (): ReadonlyArray<string> => ROOTS)
    const files = Arr.sort(Arr.dedupe((yield* Effect.forEach(targets, (target) => filesUnder(root, target))).flat().filter(inScope)), Order.String)
    const found = yield* Effect.forEach(files, (file) => Effect.map(fs.readFileString(path.join(root, file)), (text) => ({ file, violations: [...namesIn(file).map((name) => ({ line: 0, name })), ...violationsOf(text)] })))
    const red = Arr.sort(found.filter((each) => each.violations.length > 0), Order.flip(Order.mapInput(Order.Number, (each: { readonly violations: ReadonlyArray<Violation> }) => each.violations.length)))
    const count = red.reduce((sum, each) => sum + each.violations.length, 0)
    for (const each of red) {
      yield* Console.log(`${String(each.violations.length).padStart(5)}  ${each.file}`)
      if (list) yield* Console.log(each.violations.map((violation) => `         ${each.file}:${violation.line}  ${violation.name}`).join("\n"))
    }
    yield* Console.log(`core-law: ${count} provider names in ${red.length} of ${files.length} core files`)
    if (count > 0) return yield* new CoreNamesProvider({ count })
  })

if (import.meta.main)
  BunRuntime.runMain(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), "../../..")
      return yield* program(root, Bun.argv.slice(2))
    }).pipe(Effect.provide(BunServices.layer)),
    { disableErrorReporting: true, teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: () => 0, onFailure: () => 1 })) },
  )
