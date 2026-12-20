// Where a session's kernel worker runs. At home by default; a placer (the box mod, for a subagent started with `box`)
// may run it elsewhere over one exec channel: a command at home whose stdin carries the host's requests to the worker,
// whose stdout carries the worker's output and whose stderr carries its responses. The worker's own descriptors (3 for
// responses, 4 for requests, wire.ts) are made from that channel's stdio on the far side by TUNNELLED, so the frames
// and the worker are the same as at home: no port, no credential, only the channel's three streams.
import { Schema } from "effect"
import { RESPONSE_FD, REQUEST_FD } from "../wire.ts"

/** A worker placed away from home: the home command that is its channel, and where it keeps its own bindings there. */
export interface Placed {
  /** The command run at home (its own process group), whose stdin, stdout and stderr are the far worker's channel. */
  readonly argv: ReadonlyArray<string>
  /**
   * The directory, on the far side, where the worker keeps its bindings (worker/kept.ts); none: it keeps no file and
   * hands each snapshot to the host. Never a home path: the worker writes it itself.
   */
  readonly keptDir?: string
}

/** One argument quoted for a POSIX shell. */
export const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * The POSIX command, run on the far side, that starts the worker `program` with `runtime` in `cwd` over the channel:
 * its request descriptor is the channel's stdin, its response descriptor the channel's stderr, and its own stdout and
 * stderr the channel's stdout (one stream, in write order, as at home). Its stdin is empty.
 */
export const tunnelled = (runtime: string, program: string, cwd: string): string =>
  `cd ${quoted(cwd)} && exec ${quoted(runtime)} --config=/dev/null --no-env-file ${quoted(program)} ${REQUEST_FD}<&0 ${RESPONSE_FD}>&2 2>&1 </dev/null`

/** The home side: the channel's stdin from the request pipe, its stderr into the response pipe. */
export const HOME_SIDE = `exec "$@" <&${REQUEST_FD} 2>&${RESPONSE_FD}`

/**
 * The placer's RPC, served by the plugin that places workers (cmd/box) and asked by the kernel (cmd/kernel) and by an
 * external agent's plugin (cmd/acp-agent):
 * - `place` (`{ sessionID, program }`): where the session's worker runs: `{}` here, `{ argv, keptDir? }` over a channel,
 *   or `{ refused }` with why it cannot run anywhere now (a box that failed); it waits while the place is being made.
 * - `workspace` (`{ sessionID }`): the directory the session's work is in where its worker runs: `{}` here (its own
 *   folder), `{ workspace }` there, or `{ refused }`.
 */
export const WORKER_PLACE = {
  id: "dotfiles-opencode.worker-place",
  methods: {
    place: { input: { type: "object", properties: { sessionID: { type: "string" }, program: { type: "string" } }, required: ["sessionID", "program"] }, output: { type: "object" } },
    workspace: { input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] }, output: { type: "object" } },
  },
  events: {},
} as const

export const PlaceAsk = Schema.Struct({ sessionID: Schema.String, program: Schema.String })
export const WorkspaceAsk = Schema.Struct({ sessionID: Schema.String })
/** The `place` answer. */
export const PlaceAnswer = Schema.Struct({
  argv: Schema.optionalKey(Schema.Array(Schema.String)),
  keptDir: Schema.optionalKey(Schema.String),
  refused: Schema.optionalKey(Schema.String),
})
export type PlaceAnswer = typeof PlaceAnswer.Type
/** The `workspace` answer. */
export const WorkspaceAnswer = Schema.Struct({ workspace: Schema.optionalKey(Schema.String), refused: Schema.optionalKey(Schema.String) })
export type WorkspaceAnswer = typeof WorkspaceAnswer.Type

/**
 * The session metadata key a placed (boxed) session carries (cmd/box BOX_KEY): a session that has it never runs its
 * worker here, so a kernel that cannot reach the placer refuses its cell rather than run it at home.
 */
export const PLACED_KEY = "box"

/** The worker program's name, as a placer is asked for it: `program` (Bun's engine) or `psycho-program`. */
export const programName = (program: string): string => program.replace(/^.*\//, "").replace(/\.[jt]s$/, "")
