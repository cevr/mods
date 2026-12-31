// A second look at running work ends the turn, and the work's end resumes it (wait-without-polling). On a real server of
// the pair: a root's cell starts a background shell and looks at it twice with nothing new. The second look answers
// "still running; this turn ends here and its end wakes you" (mods/kernel/second-look.ts), the cell throws it, and the
// kernel's result is marked `turnEnds: true` (cmd/kernel/server.ts `resultOf`), which the host's step ends the turn
// on (the fork's session/runner/step.ts `TURN_ENDS`). So the model makes no request after that result until the
// shell's end wakes the session: the first request that carries the answer also carries the shell's end.
import { Array as Arr, Effect, Option } from "effect"
import { TURN_ENDS } from "../../mods/kernel/second-look.ts"
import { context, kernelCall, prompt, quote, session, settled, until } from "../runner/drive.ts"
import { gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

/** What the shell prints as it ends, once the scenario lets it: made by the shell, so the prompt never holds it. */
const ENDED = "LOOK_SHELL_2_ENDED"
const cellOf = (url: string) => [
  `const h = await tools.shell({ command: ${quote(`curl -s ${url} > /dev/null; echo LOOK_SHELL_$((1+1))_ENDED`)}, background: true, description: "Slow work" })`,
  "await h.refresh()",
  "await h.refresh()",
  // Joined at run time, so only the cell's own output (never its source in the prompt) holds the mark.
  'console.log(["LOOK", "REACHED"].join("_"))',
].join("\n")

export const secondLook: Scenario = {
  name: "second-look",
  covers: ["mods/kernel/", "cmd/kernel/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const id = yield* session(server)
    const page = yield* gate
    yield* prompt(server, id, `${kernelCall(cellOf(page.url("shell")))}\nverify: say LOOK_SAID`)
    // The looks are over and nothing runs in the session while its shell does: a request the turn's end did not stop has
    // been made by then. Only now does the shell end.
    yield* until(context(server, id), (text) => text.includes(TURN_ENDS), 60_000)
    const quiet = yield* settled(server)
    yield* page.open("shell")
    // The resumed turn's request carries the shell's end; wait for the model's answer after it.
    const resumed = yield* until(server.requests, (bodies) => bodies.some((body) => body.includes(TURN_ENDS) && body.includes(ENDED)), 90_000)
    const bodies = resumed.value
    const answered = Arr.findFirst(bodies, (body) => body.includes(TURN_ENDS))
    const between = bodies.filter((body) => body.includes(TURN_ENDS) && !body.includes(ENDED)).length
    return outcomeOf([
      [Option.isSome(answered), "the second look answers the terminal words, which the model reads"],
      [!bodies.some((body) => body.includes("LOOK_REACHED")), "the cell stops at the second look"],
      [quiet.held && between === 0, `no request follows the turn-ending result before the shell ends: the session settles while it runs (${between} did)`],
      [resumed.held && Option.exists(answered, (body) => body.includes(ENDED)), "the shell's end resumes the session: the first request after the answer carries the end"],
    ])
  }),
}
