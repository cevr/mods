// The Sabbath OpenCode plugin: reads the place from its options, configures the one accessor every consumer reads,
// and runs the notice, cutoff and opening loop in the server's scope. A malformed place stops the plugin at load,
// naming the field; absent options are Knowlton, QC.
import { Plugin } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Option } from "effect"
import * as Model from "./model.ts"
import * as LiveHost from "./opencode/host.ts"
import { configureFromOptions } from "./options.ts"
import { SabbathHost } from "./service.ts"

export { InvalidPlace, placeOf } from "./options.ts"

/** The plugin on the host's live layer, or a stand-in for tests. */
export const make = (externals: (ctx: Plugin.Context) => Layer.Layer<SabbathHost, never, never> = LiveHost.layer) =>
  Plugin.define({
    id: "dotfiles-opencode.sabbath",
    effect: Effect.fn("Sabbath.plugin")(function* (ctx) {
      const options = Option.getOrElse(Option.fromUndefinedOr(ctx.options), () => ({}))
      const place = yield* configureFromOptions(options).pipe(Effect.orDie)
      const services = yield* Layer.build(externals(ctx))
      const host = Context.get(services, SabbathHost)
      yield* Effect.logInfo(`sabbath: place ${place.name}; the rest is 15 minutes before Friday's sunset to 15 minutes after Saturday's`)
      yield* Effect.forkScoped(Model.run.pipe(Effect.provideService(SabbathHost, host)))
    }),
  })

export default make()
