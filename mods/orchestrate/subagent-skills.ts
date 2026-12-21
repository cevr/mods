// The skills an implementor, a verifier and a worker are offered: one table. scripts/agents.ts makes the roles' skill
// permissions from it (deny all, then allow each id), so OpenCode leaves every other skill out of their prompt and its
// skill tool refuses it; cmd/orchestrate gives their skill list these short descriptions (a root session's list keeps
// each skill's own) and tells a refused call where the skill's file is.
import { Array as Arr, Option, Record as Rec } from "effect"
import { isRole, type SystemPart } from "./role.ts"
import { SUBAGENT_SKILLS } from "./subagent-skills-table.ts"

/** The tool, and the permission action, a skill is loaded by. */
export const SKILL = "skill"

const ENTRY = /<id>([^<]+)<\/id>(\s*<name>[^<]*<\/name>\s*)<description>[\s\S]*?<\/description>/g

/** A skill list's text with the table's description on each skill it holds. */
const shortened = (text: string): string =>
  text.replace(ENTRY, (entry: string, id: string, name: string) =>
    Option.match(Rec.get(SUBAGENT_SKILLS, id), {
      onNone: () => entry,
      onSome: (description) => `<id>${id}</id>${name}<description>${description}</description>`,
    }),
  )

/** The system parts an `agent`'s request carries: a role's skill list with the table's descriptions, any other agent's as it is. */
export const withShortSkills = <P extends SystemPart>(agent: string, system: ReadonlyArray<P>): ReadonlyArray<P> => {
  if (!isRole(agent)) return system
  return Arr.map(system, (part) => ({ ...part, text: shortened(part.text) }))
}

/** What the refusal reads of a registered skill. */
interface Registered {
  readonly id: string
  readonly path: string
}

/**
 * What a role's refused load of `id` is told: the file to read. None when the call was not refused by the table (another
 * agent's, a listed skill's, or an id no skill has), so the host's own message stands.
 */
export const refusal = (agent: string, id: string, registered: ReadonlyArray<Registered>): Option.Option<string> => {
  if (!isRole(agent) || Rec.has(SUBAGENT_SKILLS, id)) return Option.none()
  return Option.map(
    Arr.findFirst(registered, (skill) => skill.id === id),
    (skill) => {
      const said = `Skill ${id} is not offered to the ${agent} agent.`
      // A skill built into OpenCode has no file on disk, and its address asks for the permission the table denies.
      if (skill.path.startsWith("skill://")) return `${said} It has no file on disk: go on without it, or ask your orchestrator.`
      return `${said} If the task needs it, read its file instead: ${skill.path}`
    },
  )
}
