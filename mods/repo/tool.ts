// The `repo` tool as the agent sees it: its name, input and description.
// One input with an `action`, like the work tool's.
import { Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"

export const NAME = "repo"

/** The fix a missing or old okra's failure names; the tool installs nothing itself. */
export const INSTALL = "bun add -g @cvr/okra"

export const RepoInput = toolInput(
  Schema.Struct({
    action: Schema.Literals(["fetch", "path", "list", "remove", "clean"]).annotate({
      description:
        "fetch: cache the spec's source (or update a cached unpinned repository) and answer its directory. path: the directory of a cached spec, or a miss; never fetches. list: every cached entry. remove: drop one entry. clean: drop entries unused for days or larger than maxSize.",
    }),
    spec: Schema.optional(Schema.String).annotate({
      description: "fetch, path, remove: owner/repo[@ref] (GitHub), npm:pkg[@version], pypi:pkg[@version] or crates:crate[@version].",
    }),
    force: Schema.optional(Schema.Boolean).annotate({ description: "fetch: delete the cached copy and fetch it again." }),
    days: Schema.optional(Schema.Int).annotate({ description: "clean: remove entries not used for this many days." }),
    maxSize: Schema.optional(Schema.String).annotate({ description: "clean: remove entries larger than this, e.g. 100M or 1G." }),
    dryRun: Schema.optional(Schema.Boolean).annotate({ description: "clean: name what would go and remove nothing." }),
  }),
)
export type RepoInput = typeof RepoInput.Type

export const DESCRIPTION = [
  "Source of outside repositories and packages from one shared cache (okra's, ~/.cache/repo), kept current and pruned by okra. Use it in place of git clone, npm pack, pip download or any download into a temp folder whenever you read an outside repository's or package's source.",
  'fetch ({ action: "fetch", spec: "owner/repo" }) answers the directory: it clones a repository not cached yet, updates a cached unpinned one to its remote\'s head, and leaves a pinned one (owner/repo@ref, npm:pkg@1.2.3) as it is. path ({ action: "path", spec }) answers the directory of a cached spec, or says it is not cached; it never reaches the network. list, remove ({ spec }) and clean ({ days?, maxSize?, dryRun? }) manage the cache; okra itself drops long-unused entries at each fetch, so there is no need to clean after use.',
  "The directory is a shared, read-only cache: read and search it, never edit, build or install inside it. Copy it out first if you must change or build it.",
].join("\n\n")
