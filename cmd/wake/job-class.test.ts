// A job is a job: its caller is asked for no class of it (the owner, 2026-12-29: "i don't think we need light or heavy").
// Every job runs as written; what a constrained host bounds is its one merge queue run (mods/orchestrate/MergeQueue.tla).
import { Formatter, Schema } from "effect"
import { lawsOf, must } from "../../sim/owed-law.ts"
import { JobInput } from "@dotfiles/opencode-wake/tools"

const law = lawsOf(new Map([["AJobHasNoClass", { unit: "merge-queue-words", fails: "the job's input asks for a class" }]]))

law("AJobHasNoClass", "the job tool's input names no heavy or light", () => {
  const asked = Formatter.formatJson(Schema.toJsonSchemaDocument(JobInput).schema).match(/\b(?:CPU-)?(?:heavy|light)\b/gi) ?? []
  return must(asked.length === 0, `the job's input asks for a class: ${[...new Set(asked)].join(", ")}`)
})
