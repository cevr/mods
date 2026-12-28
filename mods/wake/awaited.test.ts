// Whether what a restart lost is still waited on (awaited.ts), over what the host says of the session.
import { expect, test } from "bun:test"
import { isAwaited, type Standing } from "./awaited.ts"

const ROOT: Standing = { owner: "root", askedAt: 100, claimed: false }

const WAITED_ON: ReadonlyArray<readonly [name: string, standing: Standing, lost: { readonly startedAt?: number }]> = [
  ["a root's newest task's", ROOT, { startedAt: 101 }],
  ["one started as the root was asked", ROOT, { startedAt: 100 }],
  ["a root's that was never asked", { owner: "root", claimed: false }, { startedAt: 99 }],
  ["a root's of unknown age", ROOT, {}],
  ["a subagent's that owes its report", { ...ROOT, owner: "owing" }, { startedAt: 99 }],
  ["a root's cut mid-turn", { ...ROOT, claimed: true }, { startedAt: 99 }],
  ["a reported subagent's cut mid-turn", { ...ROOT, owner: "reported", claimed: true }, { startedAt: 99 }],
]
const LEFT: typeof WAITED_ON = [
  ["a root's earlier task's", ROOT, { startedAt: 99 }],
  ["a subagent's whose parent has its report", { ...ROOT, owner: "reported" }, { startedAt: 101 }],
]

for (const [name, standing, lost] of WAITED_ON) test(`${name} loss is waited on`, () => void expect(isAwaited(standing, lost)).toBe(true))
for (const [name, standing, lost] of LEFT) test(`${name} loss is not waited on`, () => void expect(isAwaited(standing, lost)).toBe(false))
