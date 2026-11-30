export interface TestSources {
  readonly files: ReadonlyArray<string>
  readonly siblings?: ReadonlyArray<string>
}

/** tests/*.test.ts: the acceptance tests, most of which run real OpenCode. */
export const acceptanceTests = (workspace: TestSources) => workspace.files.filter((file) => /^tests\/[^/]+\.test\.tsx?$/.test(file))

export const isSimSuite = (file: string) => /\.sim\.test\.tsx?$/.test(file)

/** Every suite eligible to run in the acceptance swarm. */
export const swarmTests = (workspace: TestSources) => workspace.files.filter(isSimSuite).toSorted()

/** A workspace package, not just a directory whose name is mentioned in the source. */
export const packageOf = (file: string) => {
  if (file === "decider" || file.startsWith("decider/")) return "decider"
  return /^(?:mods|cmd)\/[^/]+(?=\/[^/])/.exec(file)?.[0]
}

/** A package's tests, benchmarks and prose are not reached through that package by acceptance. */
export const isAcceptInput = (file: string) =>
  !packageOf(file) || !/(\.test\.tsx?|\.bench\.ts|\.md)$/.test(file)
