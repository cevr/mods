// Which kept scenarios a diff can touch, by the merge check's own impact data: a scenario is owed when a changed path
// falls under its `covers` (scenario.ts `coversFile`), or when its own module reaches the path through its imports, as
// the merge check reaches an acceptance test's (scripts/reach.ts `importReach`). A scenario's module is the kept file
// that names it (`name: "…"`, or a template whose fixed parts match).
import { Array as Arr, Effect, Option } from "effect"
import * as Reach from "../../scripts/reach.ts"

const NAMED = /\bname:\s*(?:"([^"]+)"|`([^`]+)`)/g

/** A matcher for one `name:` literal: a plain string as itself, a template's `${…}` parts as any word. */
const matcherOf = (match: RegExpMatchArray): RegExp =>
  new RegExp(`^${Option.getOrElse(Option.fromUndefinedOr(match[1]), () => "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${Option.getOrElse(Option.map(Option.fromUndefinedOr(match[2]), (text) => text.split(/\$\{[^}]*\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\w-]+")), () => "")}$`)

/** The names a kept file's source declares, as matchers. */
export const namesIn = (source: string): ReadonlyArray<RegExp> => [...source.matchAll(NAMED)].map(matcherOf)

/** The kept file whose declared names match `name`, among `files` (path and source each). */
export const fileOf = (files: ReadonlyArray<readonly [string, string]>, name: string): Option.Option<string> =>
  Option.map(Arr.findFirst(files, ([, source]) => namesIn(source).some((matcher) => matcher.test(name))), ([file]) => file)

/**
 * For each of `names`, the repository files its kept module reaches by import (none when no kept file names it): the
 * reach the merge check computes for a test, over this repository's workspace.
 */
export const scenarioFiles = (names: ReadonlyArray<string>) =>
  Effect.promise(() => Reach.load()).pipe(
    Effect.map((workspace) => {
      const kept = workspace.files.filter((file) => file.startsWith("scenarios/kept/") && file.endsWith(".ts"))
      const sources = kept.map((file) => [file, Reach.sourceText(file)] as const)
      const known = new Set(workspace.files)
      return new Map(names.map((name) => [name, Option.match(fileOf(sources, name), { onNone: () => new Set<string>(), onSome: (file) => Reach.importReach(workspace, file, known) })] as const))
    }),
  )
