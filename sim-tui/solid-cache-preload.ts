// Side-effect preload imported before @opentui/solid/preload in sim-tui/app.ts
// so Bun registers the disk-cached Solid JSX loader before the uncached default.
import { installSolidTransformCache } from "./solid-cache.ts"

installSolidTransformCache()
