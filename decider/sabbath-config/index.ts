// The package entry every consumer imports: the pure place and rest definitions from ../sabbath.ts, with the
// process's currentPlace() read from the opencode config's Sabbath plugin options when the plugin has not configured
// this process itself, and the defaults of sabbath() and rest() using that place.
import { Option } from "effect"
import * as Root from "../sabbath.ts"
import { placeFromConfig, resetConfigCache } from "./read.ts"

export * from "../sabbath.ts"

/** The place configured by the Sabbath plugin in this process, else the opencode config's Sabbath options, else Knowlton. */
export const currentPlace = (): Root.Place => Option.getOrElse(Root.configuredPlace(), () => placeFromConfig())

/** The Sabbath at `t` at the configured place when none is named. */
export const sabbath = (t: number, place: Root.Place = currentPlace()): Root.Span => Root.sabbath(t, place)

/** The rest at `t` at the configured place when none is named. */
export const rest = (t: number, place: Root.Place = currentPlace()): Root.Span => Root.rest(t, place)

/** Forget this process's configured place and its cached config place: tests only. */
export const resetPlace = (): void => {
  Root.resetPlace()
  resetConfigCache()
}
