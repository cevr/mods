// The kept scenarios `bun scenarios/run.ts` runs, in order.
import type { Scenario } from "../runner/scenario.ts"
import { agyEndsSignal, agyEndsStop } from "./agy-ends.ts"
import { agyHeld } from "./agy-held.ts"
import { agyQuiet } from "./agy-quiet.ts"
import { agyRelease } from "./agy-release.ts"
import { agySignedOut } from "./agy-signed-out.ts"
import { agyTranscript } from "./agy-transcript.ts"
import { agyUnread } from "./agy-unread.ts"
import { cutCell } from "./cut-cell.ts"
import { dockFrame } from "./dock-frame.ts"
import { handbackOnce } from "./handback-once.ts"
import { leafReview } from "./leaf-review.ts"
import { lostShell } from "./lost-shell.ts"
import { pluginsLoad } from "./plugins-load.ts"
import { verifyDock, verifyOrigin } from "./verify-machine.ts"
import { quietChild } from "./quiet-child.ts"

export const KEPT: ReadonlyArray<Scenario> = [pluginsLoad, handbackOnce, cutCell, agyQuiet, agySignedOut, agyHeld, agyRelease, agyTranscript, agyUnread, agyEndsStop, agyEndsSignal, quietChild, lostShell, dockFrame, verifyDock, verifyOrigin, leafReview]
