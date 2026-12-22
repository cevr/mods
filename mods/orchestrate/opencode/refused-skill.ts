// A role's load of a skill its permissions deny fails in the host's skill tool with no reason: here it is told which
// file to read instead (subagent-skills.ts).
import { type Plugin, Tool } from "@opencode/plugin/effect"
import { Effect, Option, Schema } from "effect"
import { isRole } from "../role.ts"
import { refusal, SKILL } from "../subagent-skills.ts"

/** The id a `skill` call names. */
const readCall = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

export const install = Effect.fn("RefusedSkill.install")(function* (ctx: Plugin.Context) {
  yield* ctx.tool.hook("execute.after", (event) => {
    if (event.tool !== SKILL || event.status !== "error" || !isRole(event.agent)) return Effect.void
    return ctx.skill.list().pipe(
      Effect.map((listed) => {
        const told = Option.flatMap(readCall(event.input), ({ id }) => refusal(event.agent, id, listed.data))
        if (Option.isSome(told)) event.error = new Tool.Error({ message: told.value })
      }),
      Effect.ignore,
    )
  })
})
