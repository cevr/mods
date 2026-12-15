// accept: one run of scenarios/root-turn-stays-short.ts per K against an OpenCode checkout (OPENCODE_DEV).
// The law of a root that orchestrates: its turn stays short while background results keep arriving, and the user's
// message is answered first. Each run streams K background events, RATE of them during every model step, at a pace
// that never pauses; the scripted model ends every step in text (no call), so every turn is the model's to end after
// one step. Counted, never timed: steps, deliveries and messages, read from what the server recorded and what the
// model was sent.
//
// (a) A turn ends after at most BOUND steps, whatever K is: its own step, plus at most one step for the events that
//     arrived during it; everything later waits for the next turn. Today every event a running turn receives is a
//     steer, promoted at the turn's next step boundary (the fork's SessionInbox.plan) with a fresh step allowance, so
//     one turn runs K / RATE + 1 steps and ends only when the events stop.
// (b) A user message sent while events arrive gets the model's next step, alone, ahead of every background event
//     still waiting, and that step is told the user wrote and is waiting; the model's answer is in the transcript
//     before any further background event is.
// (c) No event is lost or delivered twice: each is delivered exactly once, in arrival order, and events that queued up
//     together arrive as one digest that names each.
// (d) The turn timer (Prime's loader, mods/prime/pending.ts) counts from the current turn's first step: a step taken
//     after the model stopped starts a new turn. Its interrupt and restart cases are mods/prime/turn-timer.test.ts.
// (f) The K = 5 run, read as mods/orchestrate/RootTurn.tla's actions (tests/spec-trace.ts `rootTurnTrace`), conforms
//     to the fix's configuration (RootTurn.conform.cfg).
// (e) The bound is a root's (a session with no parent; the owner's ruling: orchestrators only). A subagent's turn
//     still reads a background result mid-turn: the results that reach it during a step are in its next step, in the
//     same execution (no idle marker between). scenarios/subagent-turn-steered.ts; green before and after the fix.
import { describe, expect, test } from "bun:test";
import * as BunServices from "@effect/platform-bun/BunServices";
import { DateTime, Effect, FileSystem, Match, Option, Path, Schema } from "effect";
import { it } from "effect-bun-test";
import { loader } from "../mods/prime/pending.ts";
import type { Message as PrimeMessage, Part } from "../mods/prime/session.ts";
import { ANSWER, USER, encode, eventId } from "../scenarios/root-turn-stays-short.ts";
import { childEventId } from "../scenarios/subagent-turn-steered.ts";
import { owned } from "./owned.ts";
import { forkRuns, keptScratch, parentEnv } from "./scratch.ts";
import { hangGuard } from "./hang-guard.ts";
import { conformTo, rootTurnTrace } from "./spec-trace.ts";

/** The steps one turn may take when the model stops at every step: its own, and one for what arrived during it. */
const BOUND = 2;
const EVENT = /ev-\d{3}/g;

const absent = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));
/** One part of a recorded step: its kind, its words, and a call's id and name. */
const RecordedPart = Schema.Struct({
  type: Schema.String,
  text: absent(Schema.String, ""),
  id: absent(Schema.String, ""),
  name: absent(Schema.String, ""),
});
/** A recorded message, as far as the laws read it. */
const RecordedMessage = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  time: Schema.Struct({ created: Schema.DateTimeUtcFromString }),
  text: absent(Schema.String, ""),
  content: absent(Schema.Array(RecordedPart), []),
});
type RecordedMessage = typeof RecordedMessage.Type;
const Step = Schema.Struct({ fresh: Schema.String, admittedBefore: absent(Schema.Number, 0) });
const RootRun = Schema.Struct({
  admitted: Schema.Array(Schema.String),
  steps: Schema.Array(Step),
  messages: Schema.Array(RecordedMessage),
});
const ChildRun = Schema.Struct({
  steps: Schema.Array(Step),
  messages: Schema.Array(RecordedMessage),
});

/** What a message says: a step's parts, as JSON, or a prompt's or a notice's text. */
const textOf = (message: RecordedMessage) =>
  Match.value(message.type).pipe(
    Match.when("assistant", () => encode(message.content)),
    Match.orElse(() => message.text),
  );
/** The events a text names, each once, in order. */
const eventsIn = (text: string) => [
  ...new Set(Array.from(text.matchAll(EVENT), (found) => found[0])),
];
const isEvent = (message: RecordedMessage) =>
  message.type === "synthetic" && eventsIn(textOf(message)).length > 0;
const isStep = (message: RecordedMessage) => message.type === "assistant";
const primePart = (part: typeof RecordedPart.Type, created: number): Part =>
  Match.value(part.type).pipe(
    Match.when("tool", (): Part => ({
      type: "tool",
      id: part.id,
      name: part.name,
      state: { status: "completed", input: {}, content: [] },
      time: { created },
    })),
    Match.orElse((): Part => ({ type: "text", text: part.text })),
  );
/** The transcript as Prime reads it (times in milliseconds). */
const asPrime = (messages: ReadonlyArray<RecordedMessage>): ReadonlyArray<PrimeMessage> =>
  messages.map((message) => {
    const time = { created: DateTime.toEpochMillis(message.time.created) };
    return Match.value(message.type).pipe(
      Match.when("assistant", (): PrimeMessage => ({
        id: message.id,
        type: "assistant",
        time,
        content: message.content.map((part) => primePart(part, time.created)),
      })),
      Match.when("user", (): PrimeMessage => ({
        id: message.id,
        type: "user",
        time,
        text: message.text,
      })),
      Match.when("synthetic", (): PrimeMessage => ({
        id: message.id,
        type: "synthetic",
        time,
        text: message.text,
      })),
      Match.when("idle", (): PrimeMessage => ({ id: message.id, type: "idle", time })),
      Match.orElse((): PrimeMessage => ({ id: message.id, type: "system", time })),
    );
  });

/**
 * Runs one opencode-drive scenario in the repository's root with this process's env and `env`, and decodes the JSON
 * it wrote to `file` (under `out`); a run that did not end well fails with its output.
 */
const drive = <S extends Schema.Top & { readonly DecodingServices: never }>(
  scenario: string,
  out: string,
  env: { readonly [name: string]: string },
  file: string,
  schema: S,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
    const child = owned(["bunx", "opencode-drive", "run", scenario], {
      cwd: root,
      env: {
        ...parentEnv,
        ...env,
        SCENARIO_OUT: out,
        OPENCODE_DRIVE_MEDIA_DIR: path.join(out, "media"),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = yield* Effect.promise(() => new Response(child.stdout).text());
    const stderr = yield* Effect.promise(() => new Response(child.stderr).text());
    const code = yield* Effect.promise(() => child.exited);
    expect({ code }, `${stdout}${stderr}`.slice(-4000)).toEqual({ code: 0 });
    const written = yield* fs.readFileString(path.join(out, file));
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(written);
  }).pipe(Effect.provide(BunServices.layer), Effect.orDie);

/** One run, made by the first case that needs it and shared by the rest (bun runs a file's cases one at a time). */
const once = <A>(make: Effect.Effect<A>) => {
  const made: Array<A> = [];
  return Effect.suspend(() =>
    Option.match(Option.fromUndefinedOr(made[0]), {
      onSome: Effect.succeed,
      onNone: () => Effect.tap(make, (value) => Effect.sync(() => made.push(value))),
    }),
  );
};

describe.skipIf(!forkRuns).each([5, 50])(
  "a root's turn under %i background events that never pause (OPENCODE_DEV)",
  (K) => {
    const kept = keptScratch(forkRuns, "root-turn-");
    const recorded = once(
      Effect.suspend(() =>
        drive(
          "scenarios/root-turn-stays-short.ts",
          kept.dir(`root-turn-${K}-`),
          { ROOT_TURN_K: String(K) },
          `root-turn-${K}.json`,
          RootRun,
        ),
      ),
    );

    it.live(
      `(a) every turn ends after at most ${BOUND} model steps, though events never stop`,
      () =>
        Effect.gen(function* () {
          const run = yield* recorded;
          // A turn is what runs between two idle markers (the execution's end the server records).
          const turns: Array<number> = [0];
          for (const message of run.messages) {
            if (message.type === "idle") turns.push(0);
            else if (isStep(message)) turns[turns.length - 1]! += 1;
          }
          expect(Math.max(...turns)).toBeLessThanOrEqual(BOUND);
        }),
      hangGuard("acceptance"),
    );

    it.live(
      "(b) the user's message gets the next step alone, told the user waits, and its answer shows before any further event",
      () =>
        Effect.gen(function* () {
          const run = yield* recorded;
          const at = run.admitted.indexOf("user");
          const step = Option.getOrElse(
            Option.fromUndefinedOr(run.steps.find((each) => each.admittedBefore > at)),
            () => ({ fresh: "", admittedBefore: 0 }),
          );
          expect(step.fresh).toContain(USER);
          // Ahead of every background event still waiting: none rides with it.
          expect(eventsIn(step.fresh)).toEqual([]);
          expect(step.fresh).toMatch(/user[^"]{0,80}waiting/i);
          const answer = run.messages.findIndex(
            (message) => isStep(message) && textOf(message).includes(ANSWER),
          );
          const prompt = run.messages.findIndex(
            (message) => message.type === "user" && textOf(message) === USER,
          );
          const laterEvent = run.messages.findIndex(
            (message, index) => index > prompt && isEvent(message),
          );
          expect(answer).toBeGreaterThan(prompt);
          if (laterEvent >= 0) expect(answer).toBeLessThan(laterEvent);
        }),
      hangGuard("acceptance"),
    );

    it.live(
      "(c) each event is delivered exactly once, in order, and those that queued together as one digest naming each",
      () =>
        Effect.gen(function* () {
          const run = yield* recorded;
          const delivered = run.messages
            .filter(isEvent)
            .flatMap((message) => eventsIn(textOf(message)));
          const expected = Array.from({ length: K }, (_, index) => eventId(index + 1));
          expect(delivered).toEqual(expected);
          // What the model was sent: each event in exactly one step's new input.
          const sentIn = expected.map((id) => ({
            id,
            steps: run.steps.flatMap((step, index) =>
              Array.from({ length: Number(step.fresh.includes(id)) }, () => index),
            ),
          }));
          expect(sentIn.filter((each) => each.steps.length !== 1)).toEqual([]);
          // Between two model steps at most one background message: several that queued up arrive as one digest.
          let between = 0;
          let most = 0;
          for (const message of run.messages) {
            if (isStep(message) || message.type === "idle") between = 0;
            else if (isEvent(message)) most = Math.max(most, ++between);
          }
          expect(most).toBe(1);
        }),
      hangGuard("acceptance"),
    );

    it.live(
      "(d) the turn timer counts from the current turn's first step, not from the first step of the busy period",
      () =>
        Effect.gen(function* () {
          const messages = asPrime((yield* recorded).messages);
          const late: Array<{ step: string; since: number | "none"; created: number }> = [];
          messages.forEach((message, index) => {
            if (message.type !== "assistant") return;
            const before = messages
              .slice(0, index)
              .findLast((each) => each.type === "assistant" || each.type === "idle");
            // A step after one in which the model stopped (no call) starts a turn.
            const starts = Option.match(Option.fromUndefinedOr(before), {
              onNone: () => true,
              onSome: (each) =>
                each.type === "idle" ||
                (each.type === "assistant" && !each.content.some((part) => part.type === "tool")),
            });
            if (!starts) return;
            const since = Option.getOrElse(
              Option.flatMap(
                Option.fromUndefinedOr(loader(messages.slice(0, index + 1), [])),
                (shown) => Option.fromUndefinedOr(shown.since),
              ),
              (): number | "none" => "none",
            );
            if (since !== message.time.created)
              late.push({ step: message.id, since, created: message.time.created });
          });
          expect(late).toEqual([]);
        }),
      hangGuard("acceptance"),
    );

    // At K = 5 (the conformance configuration's scale): the run, read as RootTurn's actions, is a behaviour of the fix,
    // so every invariant the model check proves holds of its steps (tests/root-turn-trace.test.ts gives it teeth).
    it.effect.layer(BunServices.layer)(
      "(f) the run conforms to mods/orchestrate/RootTurn.tla under the fix",
      () =>
        Effect.gen(function* () {
          if (K !== 5) return;
          const run = yield* recorded;
          const found = yield* conformTo(
            "mods/orchestrate/RootTurn.tla",
            "mods/orchestrate/RootTurn.conform.cfg",
            rootTurnTrace(run, USER),
          );
          expect([found.status, found.message]).toEqual(["conforms", ""]);
        }),
    );
  },
);

describe.skipIf(!forkRuns)("a subagent's turn under background results (OPENCODE_DEV)", () => {
  const kept = keptScratch(forkRuns, "subagent-turn-");

  it.live(
    "(e) a subagent reads the results that reached it during a step at its next step, in the same turn",
    () =>
      Effect.gen(function* () {
        const run = yield* drive(
          "scenarios/subagent-turn-steered.ts",
          kept.dir("subagent-turn-"),
          {},
          "subagent-turn.json",
          ChildRun,
        );
        const ids = [childEventId(1), childEventId(2)];
        const named = (text: string) => ids.filter((id) => text.includes(id));
        // Its first step ran while they arrived; its second step was sent both.
        expect(run.steps.map((step) => named(step.fresh))).toEqual([[], ids]);
        // One turn: no idle marker between the subagent's two steps.
        const kinds = run.messages.flatMap((message) =>
          Match.value(message.type).pipe(
            Match.when("assistant", () => ["step"]),
            Match.when("idle", () => ["idle"]),
            Match.orElse((): Array<string> => []),
          ),
        );
        expect(kinds.slice(0, kinds.lastIndexOf("step") + 1)).toEqual(["step", "step"]);
      }),
    hangGuard("acceptance"),
  );
});
