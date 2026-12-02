// The kept scenarios `bun scenarios/run.ts` runs, in order.
import type { Scenario } from "../runner/scenario.ts"
import { agyHeld } from "./agy-held.ts"
import { agyLatch } from "./agy-latch.ts"
import { agyQuiet } from "./agy-quiet.ts"
import { agyRelease } from "./agy-release.ts"
import { agySignedOut } from "./agy-signed-out.ts"
import { agyTranscript } from "./agy-transcript.ts"
import { cutCell } from "./cut-cell.ts"
import { dockFrame } from "./dock-frame.ts"
import { handbackOnce } from "./handback-once.ts"
import { leafReview } from "./leaf-review.ts"
import { lostShell } from "./lost-shell.ts"
import { pluginsLoad } from "./plugins-load.ts"
import { verifyDock, verifyOrigin } from "./verify-machine.ts"
import { quietChild } from "./quiet-child.ts"
import { recall } from "./recall.ts"

export const KEPT: ReadonlyArray<Scenario> = [pluginsLoad, handbackOnce, cutCell, agyLatch, agyQuiet, agySignedOut, agyHeld, agyRelease, agyTranscript, quietChild, lostShell, dockFrame, verifyDock, verifyOrigin, leafReview, recall]
