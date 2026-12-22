// The orchestrate roles that run a step of a unit, and the agents beside them. Plain TypeScript with no imports: the guard
// routes by them (role.ts), a call's step is read with them (step.ts), and the subagent rows label by them
// (@dotfiles/opencode-subagents).

/** The orchestrate roles a unit's one machine steps run as: implement, verify. */
export const STEPS = ["implementor", "verifier"] as const
export type Step = (typeof STEPS)[number]

export const isStep = (word: string): word is Step => (STEPS as readonly string[]).includes(word)

/**
 * The external agent (an agy worker, cmd/acp-agent) that may run any step: it runs as the role its call's `step` names,
 * and its hand-back line is read as that step's.
 */
export const AGY = "agy"
