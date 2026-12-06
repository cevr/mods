import { Effect, Layer, Option } from "effect"
import { FleetOutcome } from "../fleet.ts"
import { Fleet } from "../service.ts"

/** One record the plugin asked for: the verifier's report, when named, the batch, and its brief when the ledger holds it. */
export interface Asked {
  readonly report: string
  readonly batch: string
  readonly dotfiles?: string
  readonly text?: string
}

/**
 * Fleet in memory: each record asked lands in `asked` (a report not named as the empty string),
 * and answers `outcome`'s answer for it (`Off`, nothing to say, unless a test names one). It covers
 * the directories as `covers` answers (every one unless a test names which; none for a folder whose origin does not read).
 */
export const layer = (
  asked: Array<Asked>,
  outcome: (asked: Asked) => FleetOutcome = () => FleetOutcome.Off(),
  covers: (directory: string) => Option.Option<boolean> = () => Option.some(true),
) =>
  Layer.succeed(
    Fleet,
    Fleet.of({
      record: (input) =>
        Effect.sync(() => {
          const dotfiles = Option.flatten(Option.fromUndefinedOr(input.dotfiles))
          const each: Asked = {
            report: Option.getOrElse(input.report, () => ""),
            batch: input.batch,
            ...Option.match(dotfiles, { onNone: () => ({}), onSome: (sha) => ({ dotfiles: sha }) }),
            ...Option.match(Option.flatten(Option.fromUndefinedOr(input.text)), { onNone: () => ({}), onSome: (text) => ({ text }) }),
          }
          asked.push(each)
          return outcome(each)
        }),
      covers: (directory) => Effect.sync(() => covers(directory)),
    }),
  )
