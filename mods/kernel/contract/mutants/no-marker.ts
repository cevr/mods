// Mutant for W4: Never writes the end-of-output marker.
import { runMutant } from "./transport.ts"

await runMutant({
  endOutput: () => Promise.resolve(),
})
