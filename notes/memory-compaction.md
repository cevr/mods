# What a session holds across a compaction

Planner note (memory-compaction r1). The code specs are `mods/orchestrate/owed.test.ts` and
`mods/orchestrate/checkpoint.test.ts`; both are red until their modules exist.

## The rule

A checkpoint is derived, never written by a model and never made from the checkpoint before it. Three sources:

1. Rows in the ledger (the orchestrate binary): each cites the turn or event that made it.
2. The session's own stored turns: the user's turns of the replaced range, verbatim, each with its reference.
3. Nothing else. A fact only a fresh read can give is not carried; the checkpoint ends with how to read it.

The plugin hands the text to the host through the `compaction` hook's `result`, so the boundary makes no model
request. If the rows cannot be read in time the checkpoint still has the cursor and the user's turns, and says so.

## The record

| Kind of fact | Row | Cites | Who changes it | What ends it |
|---|---|---|---|---|
| A directive (work the user asked for) | `commitments`, kind `directive`, his words in `meta.quote` | his turn | the root, by a command | landed with a commit; closed `done` with evidence; closed `dropped` citing a later turn of his |
| A standing rule, prohibition or ruling | `decisions`, category `rule` or `ruling`, his words as the body | his turn | the root, by a command | a later decision that supersedes it, citing his turn |
| An ask (a question put to the user) | `questions` | the turn that asked | the asker; the user by answering | answered; withdrawn with a reason |
| What a thing waits on | `edges` (`question`, `owner`, `commit`, `commitment`, `time`, `manual`) | its subject | the root | met |
| Unit, lane and step state | `units`, `lanes`, `sessions`, `hand_backs`, `queue` | the event that set it | the binary's commands | closed, landed |
| A turn of his no row cites | none: the session store | itself | nobody | a row that cites it |
| The time, kernel bindings, tools, a head, what runs | none, ever | - | - | read again at use |

## Owed answers

An ask that work waits on is owed. It is listed from the moment it is asked, comes due again every `REASK_MS`
(never during the rest), and closes only by an answer or a withdrawal that says why. A thing that waits on the user
with no open ask is stranded and listed with the owed.

## The text

Headings, in order: the cursor line; owed; open directives; standing rules and rulings; ended since the last
checkpoint; work; his turns that no row cites; never carried. The budget cuts words to a head, oldest first, and never
cuts a row's id or reference. The same rows give the same bytes: no clock, no counter, no age.
