// A subagent's turn still reads a background result mid-turn, against OpenCode with a scripted model.
//
// The other half of scenarios/root-turn-stays-short.ts: there a root's background results wait for its turn to end;
// here a subagent (a session with a parent) keeps today's delivery. The root starts one subagent; while the
// subagent's first model step runs, two background results reach it, admitted the way every courier admits one
// (`session.synthetic`, `metadata.background`, `resume: true`, no delivery: the host picks it). The subagent's model
// answers in text at every step. Counted, not timed: the results ride on the subagent's first step.
//
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out bunx opencode-drive run scenarios/subagent-turn-steered.ts
// It writes, under SCENARIO_OUT, subagent-turn.json: what each subagent step was sent after its last answer, and the
// subagent's messages; tests/root-turn-stays-short.test.ts reads it.
import { BunServices } from "@effect/platform-bun";
import { Config, Effect, FileSystem, Match, Option, Queue, Schedule, Stream } from "effect";
import { encode, fresh } from "./root-turn-stays-short.ts";
import { Llm, OpenCodeDriver } from "./test-driver.ts";

export const CHILD_BRIEF = "Child brief: watch lane nine.";
export const childEventId = (n: number) => `cv-${String(n).padStart(3, "0")}`;
const EVENTS = 2;

export default Effect.gen(function* () {
  const out = yield* Config.String("SCENARIO_OUT").pipe(Config.withDefault("out"));
  const dev = yield* Config.String("OPENCODE_DEV").pipe(Config.withDefault(""));
  const fs = yield* FileSystem.FileSystem;
  return yield* OpenCodeDriver.use(
    {
      opencode: { dev },
      config: { autoupdate: false, username: "Demo" },
      tuiConfig: { animations: false, tabs: { mode: "off" } },
      tui: { viewport: { cols: 110, rows: 40 } },
      project: { git: true },
    },
    ({ ui, llm, opencode }) =>
      Effect.gen(function* () {
        const steps: Array<{ readonly fresh: string }> = [];
        const changes = yield* Queue.unbounded<string>();
        yield* Effect.forkScoped(
          opencode.event.subscribe().pipe(
            Stream.retry(Schedule.recurs(1_000)),
            Stream.runForEach((event) => Queue.offer(changes, event.type)),
          ),
          { startImmediately: true },
        );
        const child = opencode.session.list().pipe(
          Effect.flatMap((page) =>
            Option.match(
              Option.fromUndefinedOr(
                page.data.find((session) => Option.isSome(Option.fromNullishOr(session.parentID))),
              ),
              {
                onNone: () => Effect.fail("no subagent session yet"),
                onSome: Effect.succeed,
              },
            ),
          ),
        );
        /** The background results that reach the subagent while its first step runs. */
        const arrive = Effect.gen(function* () {
          const session = yield* child;
          for (let n = 1; n <= EVENTS; n++)
            yield* opencode.session.synthetic({
              sessionID: session.id,
              text: `<event id="${childEventId(n)}">background result ${childEventId(n)}</event>`,
              description: `background result ${childEventId(n)}`,
              metadata: { background: true },
              resume: true,
            });
        });
        const say = (text: string) => Stream.make(Llm.text(text), Llm.finish());
        yield* llm.serve((request) => {
          const s = encode(request);
          if (s.includes("You name conversations")) return say("Subagent turn");
          // The root: start the subagent, then answer once it reported.
          if (s.includes("call_child")) return say("Done.");
          if (!s.includes(CHILD_BRIEF))
            return Stream.make(
              Llm.toolCall({
                index: 0,
                id: "call_child",
                name: "subagent",
                input: { agent: "general", description: "Watch lane nine", prompt: CHILD_BRIEF },
              }),
              Llm.finish("tool-calls"),
            );
          // The subagent: results arrive during its first step; every step answers in text.
          steps.push({ fresh: fresh(request) });
          const during = Match.value(steps.length).pipe(
            Match.when(1, () => Stream.fromEffect(Effect.orDie(arrive)).pipe(Stream.drain)),
            Match.orElse(() => Stream.empty),
          );
          return Stream.concat(during, say("Noted."));
        });
        const messages = child.pipe(
          Effect.flatMap((session) => opencode.session.context({ sessionID: session.id })),
        );
        const done = Effect.all([opencode.session.active(), messages]).pipe(
          Effect.map(
            ([active, list]) =>
              Object.keys(active).length === 0 && encode(list).includes(childEventId(EVENTS)),
          ),
          Effect.orElseSucceed(() => false),
        );
        const until = (probe: Effect.Effect<boolean, unknown>): Effect.Effect<void, unknown> =>
          Queue.clear(changes).pipe(
            Effect.andThen(probe),
            Effect.flatMap((held) =>
              Match.value(held).pipe(
                Match.when(true, () => Effect.void),
                Match.orElse(() =>
                  Queue.take(changes).pipe(Effect.andThen(Effect.suspend(() => until(probe)))),
                ),
              ),
            ),
          );
        yield* ui.submit("Start one subagent.");
        yield* until(done).pipe(
          Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.void }),
        );
        yield* fs.writeFileString(
          `${out}/subagent-turn.json`,
          encode({ steps, messages: yield* messages.pipe(Effect.orElseSucceed(() => [])) }),
        );
      }),
  );
}).pipe(Effect.provide(BunServices.layer));
