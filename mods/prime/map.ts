// The transcript map's collapsed turns in the Prime look, without rendering:
// the words a turn's one line says (tui/map.tsx draws them). The host folds
// the transcript to one line a turn (its `session.map.turn` slot, ctrl+x g)
// and gives each its kind, its line of text, its work and its time.
import { Array as Arr, Match, Option } from "effect"

/** One collapsed turn as the host's `session.map.turn` slot gives it. */
export type MapTurn = {
  readonly sessionID: string
  readonly messageID: string
  readonly kind: "user" | "agent" | "notice" | "compaction"
  /** A prompt's first line, a notice's title, a run's first sentence (empty when it wrote none). */
  readonly text: string
  /** A notice's sender (`subagent`, `shell`, `mail`, …). */
  readonly source?: string
  readonly thoughts: number
  readonly tools: number
  /**
   * The notices the line counts, a run's (they stand in its stretch) or a notice run's, as the host words them: by who
   * sent them, a failure last in the error tone (`1 notice`, `1 shell failed`).
   */
  readonly notices?: ReadonlyArray<{ readonly text: string; readonly tone?: "error" | "warning" }>
  /** When the turn reads as happening (ms): a prompt or notice when sent, a run when its last step ended. */
  readonly time: number
  readonly selected: boolean
}

const said = (text: string) => text !== ""
const plural = (count: number) => Match.value(count).pipe(Match.when(1, () => ""), Match.orElse(() => "s"))
const counted = (count: number, noun: string) => Arr.filter([`${count} ${noun}${plural(count)}`], () => count > 0)

type Tone = "muted" | "warning" | "error"
/** A piece of a map line in its tone. */
export type MapPiece = { readonly text: string; readonly tone: Tone }

/** A line's notice counts in their tones (a failure's the error tone), none when it counts none. */
export const mapCounts = (turn: Pick<MapTurn, "notices">): ReadonlyArray<MapPiece> =>
  Arr.map(Option.getOrElse(Option.fromUndefinedOr(turn.notices), () => []), (count) => ({ text: count.text, tone: Option.getOrElse(Option.fromUndefinedOr(count.tone), (): Tone => "muted") }))

/** Pieces joined by `, ` in the muted tone. */
const listed = (pieces: ReadonlyArray<MapPiece>): ReadonlyArray<MapPiece> =>
  pieces.flatMap((piece, index) => [...Arr.filter([{ text: ", ", tone: "muted" as const }], () => index > 0), piece])

/**
 * A run's work as the transcript's folded row words it, `+ 2 thoughts, 3 tools`, then the notices its line counts
 * (`, 1 notice, 1 shell failed`, the failure in the error tone); none when it did none.
 */
export const mapWork = (turn: Pick<MapTurn, "thoughts" | "tools" | "notices">): ReadonlyArray<MapPiece> =>
  Option.match(
    Option.liftPredicate(
      [...[...counted(turn.thoughts, "thought"), ...counted(turn.tools, "tool")].map((text): MapPiece => ({ text, tone: "muted" })), ...mapCounts(turn)],
      Arr.isArrayNonEmpty,
    ),
    { onNone: (): ReadonlyArray<MapPiece> => [], onSome: (pieces) => [{ text: "+ ", tone: "muted" }, ...listed(pieces)] },
  )

/** What follows a run's sentence on its line: ` · ` and its work (its work alone when it wrote no text). */
export const mapWorkTail = (turn: Pick<MapTurn, "text" | "thoughts" | "tools" | "notices">): ReadonlyArray<MapPiece> =>
  Option.match(Option.liftPredicate(mapWork(turn), Arr.isReadonlyArrayNonEmpty), {
    onNone: (): ReadonlyArray<MapPiece> => [],
    onSome: (work) => [...Arr.filter([{ text: " · ", tone: "muted" as const }], () => said(turn.text)), ...work],
  })

/** A notice run's counts as its line words them, joined; none for a lone notice. */
export const mapRunCounts = (turn: Pick<MapTurn, "notices">): ReadonlyArray<MapPiece> => listed(mapCounts(turn))
/** How a worker's or shell's stop notice reads, in notice.ts's words and tones (`noticeGroup`). */
export type MapNotice = {
  readonly glyph: { readonly char: string; readonly tone: Tone }
  readonly actor: string
  readonly word: string
  readonly tone: Tone
  /** ` · ` and its task, or nothing when it names none. */
  readonly tail: string
}

type Ending = { readonly glyph: MapNotice["glyph"]; readonly tone: Tone }
/** How the notice's word reads: `finished` (and anything the title's pattern lets through) muted. */
const ending = (word: string): Ending =>
  Match.value(word).pipe(
    Match.when("failed", (): Ending => ({ glyph: { char: "✗", tone: "error" }, tone: "error" })),
    Match.when("cancelled", (): Ending => ({ glyph: { char: "●", tone: "warning" }, tone: "warning" })),
    Match.orElse((): Ending => ({ glyph: { char: "●", tone: "muted" }, tone: "muted" })),
  )
const group = (match: RegExpExecArray, index: number) => Option.getOrElse(Option.fromNullishOr(match[index]), () => "")

/**
 * A stop notice from its title (`Implementor finished · fix csv`, the host's outline words): `● Implementor
 * finished · fix csv`, `✗ Shell failed · …` (error), `● Worker cancelled` (warning). None for any other notice.
 */
export const mapNotice = (turn: Pick<MapTurn, "kind" | "source" | "text">): Option.Option<MapNotice> =>
  Option.liftPredicate(turn, (each) => each.kind === "notice" && (each.source === "subagent" || each.source === "shell")).pipe(
    Option.flatMap((each) => Option.fromNullishOr(/^(.+?) (finished|failed|cancelled)(?: · (.*))?$/s.exec(each.text))),
    Option.map((match) => ({
      ...ending(group(match, 2)),
      actor: group(match, 1),
      word: group(match, 2),
      tail: Arr.map(Arr.filter([group(match, 3)], said), (task) => ` · ${task}`).join(""),
    })),
  )

/** Any other notice's glyph, as the host's notice row draws it: `◎` a goal, `✉` mail, `◈` the rest. */
export const mapNoticeGlyph = (source: string): string =>
  Match.value(source).pipe(
    Match.when("goal", () => "◎"),
    Match.when("mail", () => "✉"),
    Match.orElse(() => "◈"),
  )
