import { homedir } from "node:os"
import { join } from "node:path"

/**
 * The installed skills the mods read at run time (`SKILLS_DIR`, else `~/.claude/skills`): the orchestrate
 * skill, its loop safety text and the worker agent (`AGENTS_DIR`, else `~/.claude/agents`) live in the
 * dotfiles repo, so a test that holds the mods to them reads them where a host installs them.
 */
export const SKILLS = process.env.SKILLS_DIR || join(homedir(), ".claude/skills")
export const AGENTS = process.env.AGENTS_DIR || join(homedir(), ".claude/agents")

/** A file of the installed skills, by its path under the skills directory. */
export const skillFile = (file: string) => join(SKILLS, file)

/** A module of the installed skills, typed by the caller to the names it uses. */
export const skillModule = <T>(file: string): Promise<T> => import(skillFile(file)) as Promise<T>
