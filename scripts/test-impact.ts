import { testReadInputs } from "./read-inputs.ts"
import { reach, type Workspace } from "./reach.ts"

/** The acceptance swarm's read authority: what a test declares it reads, or reaches by import. */
export const swarmInputs = (workspace: Workspace) => {
  const memo = new Map<string, ReadonlyArray<string>>()
  const known = new Set(workspace.files)
  const readers = new Map<string, Pick<ReadonlySet<string>, "has">>()
  return (test: string) => {
    const cached = readers.get(test)
    if (cached) return cached
    const inputs = testReadInputs(workspace, test)
    let reaches = (file: string): boolean => {
      const reached = reach(workspace, [test], memo, known)
      reaches = (path) => reached.has(path)
      return reaches(file)
    }
    const reads = { has: (file: string) => inputs.has(file) || reaches(file) }
    readers.set(test, reads)
    return reads
  }
}
