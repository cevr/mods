// An orchestrator's tool set at the size the 2026-12-12 riff counted (about 155 tools: 40 browse_*, 46 fal_*, 33 lab_*),
// for the catalog's fold measure. The tools of catalog.fixture.ts are real (its browse_* tools among them); the other
// browse_*, fal_* and lab_* tools are plainly synthetic: made-up names and neutral words, sized like an MCP server's.
import type { Reached } from "./tools.ts"
import { catalog as real } from "./catalog.fixture.ts"

const input = {
  type: "object",
  properties: {
    prompt: { type: "string" },
    target: { type: "string" },
    options: { type: "object", properties: { size: { type: "string" }, seed: { type: "integer" }, format: { enum: ["png", "jpeg", "json"] } } },
    timeoutMs: { type: "integer" },
  },
  required: ["target"],
}

const synthetic = (namespace: string, count: number, from: number, what: string): ReadonlyArray<Reached> =>
  Array.from({ length: count }, (_, index) => ({
    name: `${namespace}_synthetic_${String(from + index).padStart(2, "0")}`,
    description: `Synthetic ${what} tool number ${from + index}, standing in for one of the server's tools: it takes a target and options, runs one step against the server and answers with the result as text or JSON, including the identifiers a later call needs. More words the docs give.`,
    input,
  }))

const reals: ReadonlyArray<Reached> = real.map((tool) => ({ name: tool.id, description: tool.description, input: {} }))
const browseReal = reals.filter((tool) => tool.name.startsWith("browse_")).length

/** The orchestrator's tool set: the real catalog fixture, then the synthetic browse_*, fal_* and lab_* tools. */
export const orchestratorTools: ReadonlyArray<Reached> = [
  ...reals,
  ...synthetic("browse", 40 - browseReal, 1, "browser"),
  ...synthetic("fal", 46, 1, "media generation"),
  ...synthetic("lab", 33, 1, "lab"),
]

/** A worker's tool set: the same tools without the folded namespaces. */
export const workerTools: ReadonlyArray<Reached> = reals.filter((tool) => !/^(browse|fal|lab)_/.test(tool.name))
