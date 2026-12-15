// A root's turn under a stream of background events that never pauses, against OpenCode with a scripted model.
//
// The world an orchestrating root lives in: while each of its model steps runs, background results arrive (a
// subagent's report, a shell's end, a monitor's match, a message from another session). Here each one is a synthetic
// inbox item admitted the way every courier admits it (`session.synthetic`, `metadata.background`, `resume: true`,
// no delivery: the host picks it; before the fix a courier steered it, `delivery: "steer"`, and the host steers a
// background result too):
// RATE of them during each model step, until K have arrived. The model stops at every step (it answers in text, no
// tool call), so every turn is the model's to end after one step. During the third step the user writes too (a
// prompt, delivered as the composer sends it). Counted, not timed: the events ride on the model's steps, so the run
// is the same on any machine.
//
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out ROOT_TURN_K=5 bunx opencode-drive run scenarios/root-turn-stays-short.ts
// It writes, under SCENARIO_OUT, root-turn-<K>.json: the events in admission order (with the user's prompt among
// them), what each model step was sent after its last answer, and the session's messages; the laws read it
// (tests/root-turn-stays-short.test.ts).
import { BunServices } from "@effect/platform-bun";
import {
  Config,
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Queue,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { Llm, OpenCodeDriver, type Driver } from "./test-driver.ts";

type Request = Parameters<Parameters<Driver["llm"]["serve"]>[0]>[0];

const RATE = 2;
const USER_AT = 3;
export const FIRST = "Start orchestrating.";
export const USER = "Owner question: what is the state of lane seven?";
export const ANSWER = "Lane seven is green.";
export const NOTED = "Noted.";
export const eventId = (n: number) => `ev-${String(n).padStart(3, "0")}`;

/** JSON text of a value, the way the laws compare what a step was sent. */
export const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const Message = Schema.Struct({ role: Schema.String });
const Body = Schema.Struct({ messages: Schema.Array(Schema.Unknown) });
const Wrapped = Schema.Struct({ body: Body });
const isMessage = Schema.is(Message);

/** What a model request carries after the model's last answer: the input this step was given. */
export const fresh = (request: Request): string => {
  const messages = Schema.decodeUnknownOption(Wrapped)(request).pipe(
    Option.map((wrapped) => wrapped.body.messages),
    Option.orElse(() =>
      Option.map(Schema.decodeUnknownOption(Body)(request), (body) => body.messages),
    ),
    Option.getOrElse((): ReadonlyArray<unknown> => []),
  );
  const last = messages.findLastIndex(
    (message) => isMessage(message) && message.role === "assistant",
  );
  return encode(messages.slice(last + 1));
};

export default Effect.gen(function* () {
  const out = yield* Config.String("SCENARIO_OUT").pipe(Config.withDefault("out"));
  const K = yield* Config.Number("ROOT_TURN_K").pipe(Config.withDefault(5));
  const dev = yield* Config.String("OPENCODE_DEV").pipe(Config.withDefault(""));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // opencode-drive runs a copy of this file; the plugin is the checkout's it runs in.
  const escape = path.resolve("cmd/escape");
  return yield* OpenCodeDriver.use(
    {
      opencode: { dev },
      // The escape mod's server plugin writes the digest of queued results and the user-waiting notice.
      config: { autoupdate: false, username: "Demo", plugins: [{ package: escape }] },
      tuiConfig: { animations: false, tabs: { mode: "off" } },
      tui: { viewport: { cols: 110, rows: 40 } },
      project: { git: true },
    },
    ({ ui, llm, opencode }) =>
      Effect.gen(function* () {
        const admitted: Array<string> = [];
        const steps: Array<{ readonly fresh: string; readonly admittedBefore: number }> = [];
        const changes = yield* Queue.unbounded<string>();
        yield* Effect.forkScoped(
          opencode.event.subscribe().pipe(
            Stream.retry(Schedule.recurs(1_000)),
            Stream.runForEach((event) => Queue.offer(changes, event.type)),
          ),
          { startImmediately: true },
        );
        // The one session: the root the first prompt made.
        const root = opencode.session.list().pipe(
          Effect.flatMap((page) =>
            Option.match(
              Option.fromUndefinedOr(
                page.data.find((session) => Option.isNone(Option.fromNullishOr(session.parentID))),
              ),
              {
                onNone: () => Effect.fail("no root session yet"),
                onSome: Effect.succeed,
              },
            ),
          ),
        );
        let sent = 0;
        /** The events that arrive while this step runs, and the user's prompt during the USER_AT-th step. */
        const arrive = (step: number) =>
          Effect.gen(function* () {
            const session = yield* root;
            for (let i = 0; i < RATE && sent < K; i++) {
              sent++;
              const id = eventId(sent);
              admitted.push(id);
              yield* opencode.session.synthetic({
                sessionID: session.id,
                text: `<event id="${id}">background result ${id}</event>`,
                description: `background result ${id}`,
                metadata: { background: true },
                resume: true,
              });
            }
            if (step === USER_AT) {
              admitted.push("user");
              yield* opencode.session.prompt({ sessionID: session.id, text: USER });
            }
          });
        yield* llm.serve((request) => {
          const s = encode(request);
          if (s.includes("You name conversations"))
            return Stream.make(Llm.text("Root turn"), Llm.finish());
          const input = fresh(request);
          steps.push({ fresh: input, admittedBefore: admitted.length });
          const reply = Match.value(input.includes(USER)).pipe(
            Match.when(true, () => ANSWER),
            Match.orElse(() => NOTED),
          );
          return Stream.concat(
            Stream.fromEffect(
              Effect.orDie(
                arrive(steps.length).pipe(
                  Effect.mapError((e) => `${String(e)} for ${s.slice(0, 1500)}`),
                ),
              ),
            ).pipe(Stream.drain),
            Stream.make(Llm.text(reply), Llm.finish()),
          );
        });
        const messages = root.pipe(
          Effect.flatMap((session) => opencode.session.context({ sessionID: session.id })),
        );
        const done = Effect.all([opencode.session.active(), messages]).pipe(
          Effect.map(
            ([active, list]) =>
              Object.keys(active).length === 0 &&
              sent >= K &&
              encode(list).includes(eventId(K)) &&
              encode(list).includes(ANSWER),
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
        yield* ui.submit(FIRST);
        yield* until(done).pipe(
          Effect.timeoutOrElse({ duration: "3 minutes", orElse: () => Effect.void }),
        );
        yield* fs.writeFileString(
          `${out}/root-turn-${K}.json`,
          encode({ K, RATE, USER_AT, admitted, steps, messages: yield* messages }),
        );
      }),
  );
}).pipe(Effect.provide(BunServices.layer));
