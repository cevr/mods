// The package the provider "antigravity" names (mods/acp-agent/opencode/models.ts): the host loads a provider's models
// from the package its entry declares, and an entry with a package it cannot find on disk is installed from npm under
// that name. This file is that package, on disk beside the plugin, so picking an agy model as a session's model loads
// it and nothing else: its model() refuses, with the one call that runs the model (agy runs only as a subagent).
import { Data, Effect, Option } from "effect"

/** The setting each agy model and variant carries: the start string the refusal names. */
export const START_SETTING = "agyStart"

/** The one line a session or a start on another agent gets: the model runs only through the agy agent, and how. */
export const onlyThroughAgy = (model: string): string =>
  `"${model}" is an agy model: this host runs it only through the subagent tool on agent "agy" (agent: "agy", model: "${model}").`

/** A session's model built from an agy model: refused, with the call that runs it. */
export class OnlyThroughAgy extends Data.TaggedError("OnlyThroughAgy")<{ readonly model: string }> {
  override get message() {
    return onlyThroughAgy(this.model)
  }
}

/**
 * The host builds a session's model here (`model(modelID, settings)`, a provider package's one export): an agy model
 * is never one, so the host's call ends on the refusal, its message the line, the start read from the model's settings.
 */
export const model = (modelID: string, settings: { readonly [START_SETTING]?: string } = {}): never => {
  const named = Option.getOrElse(Option.fromUndefinedOr(settings[START_SETTING]), () => `antigravity/${modelID}`)
  return Effect.runSync(Effect.fail(new OnlyThroughAgy({ model: named })))
}
