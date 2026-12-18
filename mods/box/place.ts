// Where a boxed subagent's paths go. Its tools take the paths a home session would (absolute under its workspace or its
// unit directory, or relative to its workspace); each maps to a path relative to the box user's home: the workspace
// checkout under BOX_WORKSPACE, the unit's files under BOX_UNIT. Any other path is a home path, refused by name.
import { Option } from "effect"

/** The box directory the workspace is checked out in (relative to the box user's home). */
export const BOX_WORKSPACE = "workspace"
/** The box directory the unit's files are in, which come home at hand-back. */
export const BOX_UNIT = ".box/unit"

/** A boxed session's home places and where they are in its box. */
export interface Place {
  /** The home checkout the box has (absolute). */
  readonly directory: string
  /** The home unit directory whose files the box has (absolute), when the start named one. */
  readonly unit?: string
  /** The box directory the workspace is in; BOX_WORKSPACE unless a proof names another. */
  readonly root?: string
}

/** The segments of a relative path with "." dropped and ".." taken back; none when it climbs out. */
const normalized = (relative: string): Option.Option<ReadonlyArray<string>> => {
  const kept: Array<string> = []
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment !== "..") {
      kept.push(segment)
      continue
    }
    if (kept.length === 0) return Option.none()
    kept.pop()
  }
  return Option.some(kept)
}

const under = (base: string, path: string): Option.Option<string> => {
  const trimmed = base.replace(/\/+$/, "")
  if (path === trimmed) return Option.some("")
  if (path.startsWith(`${trimmed}/`)) return Option.some(path.slice(trimmed.length + 1))
  return Option.none()
}

const joined = (root: string, relative: string): Option.Option<string> =>
  Option.map(normalized(relative), (segments) => [root, ...segments].join("/"))

/** The workspace's directory in the box. */
export const rootOf = (place: Place): string => Option.getOrElse(Option.fromUndefinedOr(place.root), () => BOX_WORKSPACE)

/**
 * A tool's path in the box: relative to the workspace, or absolute under the home workspace or unit directory. None
 * for any other path (another home folder, "~", one that climbs out with ".."): a home path the box never takes.
 */
export const boxPath = (place: Place, path: string): Option.Option<string> => {
  if (path.startsWith("~")) return Option.none()
  if (!path.startsWith("/")) return joined(rootOf(place), path)
  const inWorkspace = under(place.directory, path)
  if (Option.isSome(inWorkspace)) return joined(rootOf(place), inWorkspace.value)
  return Option.flatMap(Option.fromUndefinedOr(place.unit), (unit) => Option.flatMap(under(unit, path), (relative) => joined(BOX_UNIT, relative)))
}

/** A box path as the subagent reads it again: its home path. */
export const homePath = (place: Place, path: string): string => {
  const root = rootOf(place)
  if (path === root) return place.directory
  if (path.startsWith(`${root}/`)) return `${place.directory}/${path.slice(root.length + 1)}`
  const unit = Option.fromUndefinedOr(place.unit)
  if (Option.isSome(unit) && path.startsWith(`${BOX_UNIT}/`)) return `${unit.value}/${path.slice(BOX_UNIT.length + 1)}`
  return path
}
