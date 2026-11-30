import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Path } from "effect"
import { OUT, renderAgents, ROOT } from "../scripts/agents.ts"
import { externalInput, readInputText, readScratchFileSync, scratchInput } from "./read-path.ts"
import { AGENTS, skillFile, skillModule } from "./skills.ts"

const source = await skillModule<{ agentFile(role: string, protocol: string, safety: string): string; ROLES: Readonly<Record<string, string>> }>("orchestrate/scripts/agents.ts")

const installed = (file: string) => readFileSync(externalInput(file), "utf8")

/** The checked installed-source case of the same agent compiler. */
export const checkoutAgents = (root = ROOT) => renderAgents(root, source, {
  protocol: installed(skillFile("orchestrate/protocol.md")),
  safety: installed(skillFile("loop/safety.md")),
  skill: installed(skillFile("orchestrate/SKILL.md")),
  worker: installed(join(AGENTS, "worker.md")),
})

export const writtenAgents = () => readInputText(OUT)

/** The --source case changes the source texts, not the compiler code. */
export const scratchAgents = (root: string, sourceDir: string, path: Path.Path) => {
  const dir = scratchInput(sourceDir)
  return renderAgents(root, source, {
    protocol: readScratchFileSync(path.join(dir, "protocol.md"), "utf8"),
    safety: readScratchFileSync(path.join(dir, "../loop/safety.md"), "utf8"),
    skill: readScratchFileSync(path.join(dir, "SKILL.md"), "utf8"),
    worker: readScratchFileSync(path.join(dir, "../../agents/worker.md"), "utf8"),
  })
}
