/**
 * A child session's note: one line a plugin that runs the child's turns leaves in the session's metadata under
 * `NOTE_KEY` (the acp-agent mod: an agy worker started on a login whose usage is not read), which the child's
 * observation carries to whoever reads the child (the subagent tool's start answer, a handle's observation). The
 * child's transcript and prompt never hold it.
 */
import { Option, Schema } from "effect"

export const NOTE_KEY = "childNote"

const Noted = Schema.Struct({ [NOTE_KEY]: Schema.String.check(Schema.isMinLength(1)) })
const decodeNoted = Schema.decodeUnknownOption(Noted)

/** The note a session's metadata holds: a line under `NOTE_KEY` that is not empty. */
export const noteOf = (metadata?: { readonly [NOTE_KEY]?: unknown }): Option.Option<string> => Option.map(decodeNoted(metadata), (noted) => noted[NOTE_KEY])
