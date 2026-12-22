// What a test reads at run time, over scripts/reach.ts's workspace: its declared, observed and proven read inputs
// (scripts/test-reads.ts, which parses with oxc), and what an acceptance file reaches and is keyed on with them. Apart
// from reach.ts, so a program that only follows imports (scenarios/runner/impact.ts) loads no native parser.
import { Effect, Option, Path } from "effect"
import { acceptKey } from "./accept-key.ts"
import { ALL_READS, readMatcher } from "./read-declarations.ts"
import { hashOf, importsOf, NO_LINKS, NO_SPELLINGS, reach, resolveLocal, ROOT, sourceText, type Workspace, workspaceFiles } from "./reach.ts"
import { projectReads } from "./test-compiler-inputs.ts"
import { linkAliases, linkReads, linkTarget } from "./test-links.ts"
import { spellingReads } from "./test-path-spellings.ts"
import { isAcceptInput } from "./test-population.ts"
import { emptyReadMap } from "./test-read-map.ts"
import { projectReadChecker } from "./test-read-project.ts"

const path = Effect.runSync(Effect.provide(Path.Path, Path.layer))

const analyzers = new WeakMap<Workspace, ReturnType<typeof readAnalyzer>>()
const readAnalyzer = (workspace: Workspace) => {
  const links = workspace.links || NO_LINKS
  const files = workspaceFiles(workspace).filter((file) => !Option.exists(Option.fromUndefinedOr(links.get(file)), ({ target }) => Option.isNone(target)))
  const check = projectReadChecker(ROOT, [...files, ...files.flatMap((file) => linkAliases(links, file))], (file) => sourceText(linkTarget(links, file)))
  const result = new Map<string, ReturnType<typeof check>>()
  return (file: string) => {
    const existing = result.get(file)
    if (existing) return existing
    const read = check(file, sourceText(file))
    result.set(file, read)
    return read
  }
}

export const inspectReads = (workspace: Workspace, file: string) => {
  const analyze = analyzers.get(workspace) ?? readAnalyzer(workspace)
  analyzers.set(workspace, analyze)
  return analyze(file)
}

const authorities = new WeakMap<Workspace, Map<string, ReturnType<typeof authorityOf>>>()
const workspacePaths = new WeakMap<Workspace, ReadonlySet<string>>()

const pathsOf = (workspace: Workspace) => {
  const existing = workspacePaths.get(workspace)
  if (existing) return existing
  const paths = new Set(workspace.files)
  workspacePaths.set(workspace, paths)
  return paths
}

/** Top-level script tests deliberately walk imports only inside scripts/; direct outer modules are still inputs. */
const externalScriptImports = (workspace: Workspace, test: string): ReadonlyArray<string> => {
  if (!/^scripts\/[^/]+\.test\.tsx?$/.test(test)) return []
  const known = pathsOf(workspace)
  return importsOf(test, sourceText(test)).filter((specifier) => specifier.startsWith("../")).map((specifier) => {
    const resolved = resolveLocal(known, test, specifier, workspace.links)
    if (resolved) return resolved
    return path.join(path.dirname(test), specifier)
  })
}

const authorityOf = (workspace: Workspace, test: string) => {
  const read = inspectReads(workspace, test)
  const runtimeReads = workspace.runtimeReads || emptyReadMap
  const configs = runtimeReads.compilerProjects[test] || []
  const compiler = projectReads(configs, workspace.compilerInputs)
  const compilerReason = (read.opensCompiler || configs.length > 0) && (configs.length === 0 || !compiler.ready) &&
    "TypeScript project: no complete native project inventory"
  const paths = runtimeReads.paths[test] ?? []
  const imports = externalScriptImports(workspace, test)
  const patterns = read.patterns.filter((pattern) => pattern !== ALL_READS)
  const spelling = spellingReads(workspace.spellings || NO_SPELLINGS, patterns, paths, read.literalPaths)
  const directPaths = spelling.paths
  const directories = directPaths.filter((file) => file.endsWith("/"))
  const exact = new Set([...directPaths.filter((file) => !file.endsWith("/")), ...spelling.literalPaths, ...imports, ...compiler.exact])
  const matches = readMatcher(spelling.patterns)
  const direct = (file: string) => exact.has(file) || matches(file) || directories.some((prefix) => file.startsWith(prefix))
  const links = workspace.links || NO_LINKS
  const linked = linkReads(links, direct, exact, [...spelling.patterns, ...directories])
  const linkReason = linked.unsafe && `tracked symlink is dangling or resolves outside checkout: ${linked.unsafe}`
  const spellingReason = spelling.ambiguous && "tracked read spelling is ambiguous or cannot be resolved"
  const reason = runtimeReads.untracedSubprocesses[test] || compilerReason || linkReason || spellingReason
  const subprocessReason = Option.getOrUndefined(Option.liftPredicate(reason, Boolean))
  const unknown = read.classification === "unknown" || Boolean(subprocessReason)
  const observationsFor = (file: string) => {
    const spellings = [file, ...linkAliases(links, file)]
    return [...directPaths.filter((entry) => spellings.some((name) => entry === name || (entry.endsWith("/") && name.startsWith(entry)))), ...configs.filter((config) => workspace.compilerInputs?.get(config)?.has(file))]
  }
  return { unknown, subprocessReason, spellingIssues: spelling.rejected, exact: new Set([...exact, ...linked.canonical]), imports, positive: linked.has, observationsFor, linkKey: linked.fingerprint, has: (file: string) => unknown || linked.has(file) }
}

/** Runtime reads have one authority for selection, cache inputs and the coverage audit.
 * Unknown scope always selects, but is not evidence that any one observed path has a positive witness.
 */
export const testReadInputs = (workspace: Workspace, test: string) => {
  const cached = authorities.get(workspace) ?? new Map<string, ReturnType<typeof authorityOf>>()
  authorities.set(workspace, cached)
  const prior = cached.get(test)
  if (prior) return prior
  const authority = authorityOf(workspace, test)
  cached.set(test, authority)
  return authority
}

/** Runtime inputs, even if they are docs or a suite: proved static, explicitly bounded, or conservative. */
export const declaredInputs = (workspace: Workspace, file: string): ReadonlyArray<string> => {
  const inputs = testReadInputs(workspace, file)
  return [...new Set([...inputs.exact, ...[...workspace.files, ...(workspace.siblings ?? [])].filter(inputs.has)])]
}

/** Only unknown-input tests also follow Git's object identity (relevant to archives and history). */
export const readState = (workspace: Workspace, file: string): string =>
  (testReadInputs(workspace, file).unknown && workspace.head) || ""

export const readKeyState = (workspace: Workspace, file: string) =>
  [readState(workspace, file), testReadInputs(workspace, file).linkKey].filter(Boolean).join("\n")

/** What an acceptance file reaches as an input: the file itself and its reach (`reach`), less what `isAcceptInput` leaves out. */
export const acceptReach = (workspace: Workspace, file: string, memo = new Map<string, ReadonlyArray<string>>()): ReadonlySet<string> =>
  new Set([file, ...[...reach(workspace, [file], memo)].filter(isAcceptInput), ...declaredInputs(workspace, file)])

export const acceptReadKey = (workspace: Workspace, test: string, shared: string, reached: Iterable<string>) =>
  acceptKey(shared, reached, hashOf, readKeyState(workspace, test))
