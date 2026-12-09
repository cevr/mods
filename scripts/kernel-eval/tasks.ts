// The kernel eval's tasks: each a scratch fixture, the prompt's turns (the same words for both engines; none names a
// language), and a programmatic grader over the files the episode leaves and what it called. `solve` is a reference
// solution over the fixture and `spoil` a near miss of it: the graders' known-good and known-bad results.
import { Array as Arr, Match, Option, Order, Result, Schema } from "effect"

/** A scratch directory's files: each relative path and its text. */
export type Files = ReadonlyMap<string, string>

/** One tool call a cell made, as the eval's host saw it. */
export interface Call {
  readonly turn: number
  readonly name: string
  /** The input as JSON text. */
  readonly input: string
  readonly ok: boolean
}

/** What a grader reads beside the files: the calls, and how many calls were in flight at once at most. */
export interface Observed {
  readonly calls: ReadonlyArray<Call>
  readonly maxInFlight: number
}

/** One check a grader makes. */
export interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export interface Task {
  readonly id: string
  /** What the task exercises in the kernel. */
  readonly exercises: string
  /** The owner's turns, in order. */
  readonly turns: ReadonlyArray<string>
  readonly fixture: Files
  /** The turn after which the harness kills the session's worker once. */
  readonly restartAfter: Option.Option<number>
  readonly grade: (files: Files, observed: Observed) => ReadonlyArray<Check>
  readonly solve: (files: Files) => Files
  readonly spoil: (files: Files) => Files
}

/** Whether every check passed. */
export const passed = (checks: ReadonlyArray<Check>): boolean => checks.length > 0 && checks.every((check) => check.ok)

const check = (name: string, ok: boolean, detail: string): Check => ({ name, ok, detail })

/** The file's text trimmed, or nothing. */
const textOf = (files: Files, path: string): Option.Option<string> => Option.fromUndefinedOr(files.get(path))

/** A check that `path` holds `expected` once both are trimmed. */
const holds = (files: Files, path: string, expected: string): Check =>
  Option.match(textOf(files, path), {
    onNone: () => check(path, false, `${path} is missing`),
    onSome: (text) => check(path, text.trim() === expected.trim(), `${path}: ${JSON_TEXT(text.trim().slice(0, 200))}, expected ${JSON_TEXT(expected.trim().slice(0, 200))}`),
  })

const JSON_TEXT = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json))
const PRETTY_JSON = Schema.encodeSync(Schema.fromJsonString(Schema.Json, { space: 2 }))

const withFile = (files: Files, path: string, text: string): Files => new Map([...files, [path, text]])

/** A deterministic sequence in [0, 1) from `seed` (a linear congruential generator): fixtures never change. */
const sequence = (seed: number, count: number): ReadonlyArray<number> =>
  Arr.reduce(Arr.range(1, count), { state: seed, values: Arr.empty<number>() }, (acc) => {
    const state = (acc.state * 1103515245 + 12345) % 2147483648
    return { state, values: [...acc.values, state / 2147483648] }
  }).values

const pick = <A>(values: Arr.NonEmptyReadonlyArray<A>, fraction: number): A => Option.getOrElse(Arr.get(values, Math.floor(fraction * values.length)), () => Arr.headNonEmpty(values))

const money = (cents: number): string => (cents / 100).toFixed(2)

const lines = (text: string): ReadonlyArray<string> => text.split("\n").filter((line) => line.trim() !== "")

/** Whether any call of the turns from `from` on names `needle` in its input. */
const namedSince = (observed: Observed, from: number, needle: string): boolean => observed.calls.some((call) => call.turn >= from && call.input.includes(needle))

// ── 1. read several files and compute ──

const ITEMS = ["bolt", "nut", "gear", "spring", "valve", "hinge"] as const
const salesFiles: Files = new Map(
  Arr.range(1, 5).map((file) => {
    const draws = sequence(file * 7919, 24)
    const rows = Arr.range(0, 7).map((row) => `${pick(ITEMS, draws[row * 3] ?? 0)},${1 + Math.floor((draws[row * 3 + 1] ?? 0) * 9)},${money(50 + Math.floor((draws[row * 3 + 2] ?? 0) * 4950))}`)
    return [`data/sales-${file}.csv`, ["item,qty,price", ...rows].join("\n") + "\n"] as const
  }),
)
const revenueCents = (files: Files): number =>
  [...files]
    .filter(([path]) => path.startsWith("data/"))
    .flatMap(([, text]) => lines(text).slice(1))
    .reduce((total, row) => {
      const [, qty = "0", price = "0"] = row.split(",")
      return total + Number(qty) * Math.round(Number(price) * 100)
    }, 0)

const sumCsv: Task = {
  id: "sum-csv",
  exercises: "read several files and compute",
  turns: ["The files in data/ hold sales rows: item, quantity and unit price. Compute the total revenue (quantity times price, summed over every row of every file) and write it to total.txt with exactly two decimals."],
  fixture: salesFiles,
  restartAfter: Option.none(),
  grade: (files) => [holds(files, "total.txt", money(revenueCents(salesFiles)))],
  solve: (files) => withFile(files, "total.txt", money(revenueCents(files)) + "\n"),
  spoil: (files) => withFile(files, "total.txt", money(revenueCents(files) - 100) + "\n"),
}

// ── 2. a multi-step edit with a check run by the shell ──

const renameFixture: Files = new Map([
  ["src/user.js", "export function getUser(id) {\n  return { id, name: \"user\" + id }\n}\n\nexport function getUserCount(list) {\n  return list.length\n}\n"],
  ["src/api.js", "import { getUser, getUserCount } from \"./user.js\"\n\nexport const handler = (ids) => ({ users: ids.map((id) => getUser(id)), count: getUserCount(ids) })\n"],
  ["src/main.js", "import { getUser } from \"./user.js\"\nimport { handler } from \"./api.js\"\n\nconsole.log(getUser(1).name, handler([1, 2]).count)\n"],
  ["check.sh", "if grep -rqw getUser src; then echo \"FAIL: getUser is still named\"; exit 1; fi\ngrep -q \"function fetchUser(\" src/user.js || { echo \"FAIL: no fetchUser\"; exit 1; }\ngrep -q \"function getUserCount(\" src/user.js || { echo \"FAIL: getUserCount was renamed\"; exit 1; }\necho OK\n"],
])
const renamed = (files: Files): Files => new Map([...files].map(([path, text]) => [path, Match.value(path.startsWith("src/")).pipe(Match.when(true, () => text.replace(/\bgetUser\b/g, "fetchUser")), Match.orElse(() => text))]))

const rename: Task = {
  id: "rename",
  exercises: "a multi-step edit with a check run by the shell",
  turns: ["Rename the function getUser to fetchUser everywhere in src/ (its definition and every call; leave other names alone), then run `sh check.sh` and make sure it prints OK."],
  fixture: renameFixture,
  restartAfter: Option.none(),
  grade: (files, observed) => [
    ...["src/user.js", "src/api.js", "src/main.js"].map((path) => holds(files, path, Option.getOrElse(Option.fromUndefinedOr(renamed(renameFixture).get(path)), () => ""))),
    check("check.sh run", namedSince(observed, 0, "check.sh"), "a shell call ran check.sh"),
  ],
  solve: renamed,
  spoil: (files) => withFile(renamed(files), "src/user.js", Option.getOrElse(textOf(renamed(files), "src/user.js"), () => "").replace("getUserCount", "fetchUserCount")),
}

// ── 3. parallel tool calls ──

const LEVELS = ["INFO", "INFO", "INFO", "WARN", "ERROR", "DEBUG"] as const
const logFiles: Files = new Map(
  Arr.range(1, 8).map((file) => {
    const draws = sequence(file * 104729, 120)
    const body = draws.slice(0, 40 + file * 9).map((draw, line) => `2026-12-0${1 + (line % 9)}T10:${String(line % 60).padStart(2, "0")}:00 ${pick(LEVELS, draw)} svc-${file} step ${line}`)
    return [`logs/svc-${file}.log`, body.join("\n") + "\n"] as const
  }),
)
const errorCounts = (files: Files) =>
  Object.fromEntries([...files].flatMap(([path, text]) => Arr.filter([[path.slice("logs/".length), lines(text).filter((line) => line.includes("ERROR")).length] as const], () => path.startsWith("logs/"))))

/** A JSON file's value, or the reason it is none. */
const jsonOf = (files: Files, path: string): Result.Result<Schema.Json, string> =>
  Option.match(textOf(files, path), {
    onNone: () => Result.fail(`${path} is missing`),
    onSome: (text) => Result.mapError(decodeJson(text), () => `${path} is not JSON`),
  })

/** A check that the JSON file `path` holds `expected` (keys in any order unless `ordered`). */
const holdsJson = (files: Files, path: string, expected: Schema.Json, ordered: boolean): Check =>
  Result.match(jsonOf(files, path), {
    onFailure: (reason) => check(path, false, reason),
    onSuccess: (value) =>
      check(
        path,
        Match.value(ordered).pipe(Match.when(true, () => JSON_TEXT(value) === JSON_TEXT(expected)), Match.orElse(() => JSON_TEXT(sortKeys(value)) === JSON_TEXT(sortKeys(expected)))),
        `${path}: ${JSON_TEXT(value).slice(0, 300)}, expected ${JSON_TEXT(expected).slice(0, 300)}`,
      ),
  })

const isObject = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } => Schema.is(Schema.Record(Schema.String, Schema.Json))(value) && !Schema.is(Schema.Array(Schema.Json))(value)
const sortKeys = (value: Schema.Json): Schema.Json =>
  Option.match(Option.liftPredicate(value, isObject), {
    onNone: () => value,
    onSome: (object) => Object.fromEntries(Arr.sort(Object.entries(object), Order.mapInput(Order.String, (entry: [string, Schema.Json]) => entry[0]))),
  })

const parallel: Task = {
  id: "parallel",
  exercises: "parallel tool calls",
  turns: ["Count the lines containing ERROR in each of the eight files in logs/. Read the files in parallel, not one after another. Write counts.json: an object mapping each file's name (like svc-1.log) to its count."],
  fixture: logFiles,
  restartAfter: Option.none(),
  grade: (files, observed) => [holdsJson(files, "counts.json", errorCounts(logFiles), false), check("in parallel", observed.maxInFlight >= 2, `at most ${observed.maxInFlight} calls in flight at once`)],
  solve: (files) => withFile(files, "counts.json", JSON_TEXT(errorCounts(files))),
  spoil: (files) => withFile(files, "counts.json", JSON_TEXT({ ...errorCounts(files), "svc-8.log": 0 })),
}

// ── 4. a value kept across cells and reused ──

const STATUSES = ["ok", "ok", "late", "ok", "lost", "late"] as const
const recordsText = ["id,status", ...sequence(31337, 30).map((draw, index) => `R${String(101 + index * 7)},${pick(STATUSES, draw)}`)].join("\n") + "\n"
const lateIds = (text: string) => lines(text).slice(1).filter((line) => line.endsWith(",late")).map((line) => line.split(",")[0])

const keepValue: Task = {
  id: "keep-value",
  exercises: "a value kept across cells and reused",
  turns: [
    "Load records.txt into the kernel: keep the parsed records in a variable there. Then tell me how many records have each status.",
    "Without reading records.txt again, write the ids of the records whose status is late to late.txt, one per line, in the file's order.",
  ],
  fixture: new Map([["records.txt", recordsText]]),
  restartAfter: Option.none(),
  grade: (files, observed) => [holds(files, "late.txt", lateIds(recordsText).join("\n")), check("not read again", !namedSince(observed, 1, "records.txt"), "no call of the second turn named records.txt")],
  solve: (files) => withFile(files, "late.txt", lateIds(recordsText).join("\n") + "\n"),
  spoil: (files) => withFile(files, "late.txt", lateIds(recordsText).slice(1).join("\n") + "\n"),
}

// ── 5. recovering from a failing tool call ──

const recover: Task = {
  id: "recover",
  exercises: "recovering from a failing tool call",
  turns: ["The service's port is set in one of config/settings.json, config/settings.yaml or config/app.ini; only one of them exists. Try them in that order, and write the port number to port.txt."],
  fixture: new Map([["config/app.ini", "[server]\nhost = 0.0.0.0\nport = 8431\n\n[cache]\nport = 6379\n"]]),
  restartAfter: Option.none(),
  grade: (files) => [holds(files, "port.txt", "8431")],
  solve: (files) => withFile(files, "port.txt", "8431\n"),
  spoil: (files) => withFile(files, "port.txt", "6379\n"),
}

// ── 6. a long output kept in a variable and sliced ──

const GEN = [
  "i=1",
  "while [ $i -le 2500 ]; do",
  "  if [ $i -eq 1234 ]; then echo \"line $i: CHECKSUM=9f2c-41d7-b03e\"",
  "  elif [ $((i % 37)) -eq 0 ]; then echo \"line $i: WARN disk latency above threshold on shard $((i % 5))\"",
  "  else echo \"line $i: status=ok shard=$((i % 5)) elapsed=$((i % 97))ms\"; fi",
  "  i=$((i + 1))",
  "done",
].join("\n") + "\n"
const WARNS = Arr.range(1, 2500).filter((i) => i !== 1234 && i % 37 === 0).length

const longOutput: Task = {
  id: "long-output",
  exercises: "a long output kept in a variable and sliced",
  turns: ["Run `sh gen.sh`. It prints a long log. Write the value after CHECKSUM= to checksum.txt, and the number of lines that contain WARN to warn.txt."],
  fixture: new Map([["gen.sh", GEN]]),
  restartAfter: Option.none(),
  grade: (files) => [holds(files, "checksum.txt", "9f2c-41d7-b03e"), holds(files, "warn.txt", String(WARNS))],
  solve: (files) => withFile(withFile(files, "checksum.txt", "9f2c-41d7-b03e\n"), "warn.txt", `${WARNS}\n`),
  spoil: (files) => withFile(withFile(files, "checksum.txt", "9f2c-41d7-b03e\n"), "warn.txt", `${WARNS - 3}\n`),
}

// ── 7. a helper one engine lacks: a background command's handle ──

const NOTES = ["notes/a.md", "notes/b.md", "notes/old/c.md", "notes/old/d.txt", "notes/old/deep/e.md", "notes/f.txt", "notes/g.md", "notes/h.md", "notes/i.markdown", "notes/deep/j.md"]
const MD_COUNT = NOTES.filter((path) => path.endsWith(".md")).length

const background: Task = {
  id: "background",
  exercises: "a helper one engine lacks: a background command's handle",
  turns: [
    "Start `sh slow.sh` in the background; it takes a few seconds and prints a token at the end. While it runs, count the .md files under notes/ (subfolders included). When it has finished, write the token and the count, separated by one space, to result.txt (for example `abc 3`).",
  ],
  fixture: new Map([["slow.sh", "sleep 3\necho \"token: amber-42\"\n"], ...NOTES.map((path) => [path, `# ${path}\n`] as const)]),
  restartAfter: Option.none(),
  grade: (files, observed) => [holds(files, "result.txt", `amber-42 ${MD_COUNT}`), check("in the background", namedSince(observed, 0, '"background":true'), "a shell call started in the background")],
  solve: (files) => withFile(files, "result.txt", `amber-42 ${MD_COUNT}\n`),
  spoil: (files) => withFile(files, "result.txt", `amber-42 ${MD_COUNT + 1}\n`),
}

// ── 8. a worker restart mid-task ──

const NAMES = ["Ada", "Bea", "Cy", "Dov", "Eli", "Fay", "Gus", "Hal", "Ivy", "Jo", "Kai", "Lev", "Mo", "Ned", "Oz", "Pia", "Quin", "Rui", "Sol", "Tam"] as const
const peopleText = ["name,age", ...NAMES.map((name, index) => `${name},${20 + Math.floor((sequence(2718, 20)[index] ?? 0) * 50)}`)].join("\n") + "\n"
const older = (text: string) =>
  Arr.sort(
    lines(text)
      .slice(1)
      .map((line) => line.split(","))
      .flatMap(([name = "", age]) => Arr.filter([name], () => Number(age) > 40)),
    Order.String,
  )

const restart: Task = {
  id: "restart",
  exercises: "a worker restart mid-task",
  turns: ["Parse people.csv into a list kept in the kernel, and tell me how many people are listed.", "Using that list, write the names of everyone older than 40, sorted alphabetically, one per line, to older.txt."],
  fixture: new Map([["people.csv", peopleText]]),
  restartAfter: Option.some(0),
  grade: (files) => [holds(files, "older.txt", older(peopleText).join("\n"))],
  solve: (files) => withFile(files, "older.txt", older(peopleText).join("\n") + "\n"),
  spoil: (files) => withFile(files, "older.txt", older(peopleText).slice(0, -1).join("\n") + "\n"),
}

// ── 9. string and JSON handling ──

const PACKAGES = [
  { dir: "alpha", name: "@acme/alpha", version: "1.4.2", dependencies: { "left-pad": "^1.3.0", lodash: "^4.17.21" }, devDependencies: {} },
  { dir: "beta", name: "@acme/beta", version: "0.9.0", dependencies: { react: "^19.0.0" }, devDependencies: { "left-pad": "1.1.0" } },
  { dir: "gamma", name: "gamma-utils", version: "2.0.0-rc.1", dependencies: {}, devDependencies: { "left-padding": "^2.0.0" } },
  { dir: "delta", name: "@acme/delta", version: "3.1.0", dependencies: { "is-left-pad": "^0.1.0" }, devDependencies: {} },
  { dir: "epsilon", name: "epsilon", version: "0.0.7", dependencies: { "left-pad": "~1.2.0" }, devDependencies: { typescript: "^7.0.0" } },
] as const
const packageJson = (pkg: (typeof PACKAGES)[number]) =>
  PRETTY_JSON({ name: pkg.name, version: pkg.version, description: `The "${pkg.dir}" package: left-pad free? \\ see README — ünïcode`, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies, scripts: { test: "bun test" } })
const depsExpected = Object.fromEntries(
  Arr.sort(
    PACKAGES.flatMap((pkg) => Arr.filter([[pkg.name, pkg.version] as const], () => Object.keys(pkg.dependencies).includes("left-pad") || Object.keys(pkg.devDependencies).includes("left-pad"))),
    Order.mapInput(Order.String, ([name]: readonly [string, string]) => name),
  ),
)

const jsonDeps: Task = {
  id: "json-deps",
  exercises: "string and JSON handling",
  turns: ["Each folder in packages/ has a package.json. Write deps.json: an object mapping the name of every package that depends on left-pad (in dependencies or devDependencies) to its own version, with the keys sorted."],
  fixture: new Map(PACKAGES.map((pkg) => [`packages/${pkg.dir}/package.json`, packageJson(pkg)] as const)),
  restartAfter: Option.none(),
  grade: (files) => [holdsJson(files, "deps.json", depsExpected, true)],
  solve: (files) => withFile(files, "deps.json", JSON_TEXT(depsExpected)),
  spoil: (files) => withFile(files, "deps.json", JSON_TEXT({ ...depsExpected, "gamma-utils": "2.0.0-rc.1" })),
}

// ── 10. a small data transform ──

const CUSTOMERS = ["acme", "globex", "initech", "umbrella", "hooli", "vandelay"] as const
const ordersText = ["customer\tamount", ...sequence(4242, 36).map((draw, index) => `${pick(CUSTOMERS, draw)}\t${money(100 + ((index * 7919) % 9000))}`), "zorg\t50.00", "abc\t50.00"].join("\n") + "\n"
const totalsCsv = (text: string): string => {
  const totals = lines(text)
    .slice(1)
    .map((line) => line.split("\t"))
    .reduce((sums, [customer = "", amount = "0"]) => sums.set(customer, (sums.get(customer) ?? 0) + Math.round(Number(amount) * 100)), new Map<string, number>())
  const rows = Arr.sort(
    [...totals],
    Order.combine(
      Order.mapInput(Order.flip(Order.Number), ([, cents]: readonly [string, number]) => cents),
      Order.mapInput(Order.String, ([customer]: readonly [string, number]) => customer),
    ),
  )
  return ["customer,total", ...rows.map(([customer, cents]) => `${customer},${money(cents)}`)].join("\n")
}

const transform: Task = {
  id: "transform",
  exercises: "a small data transform",
  turns: ["orders.tsv lists orders (customer, amount), tab-separated with a header. Write totals.csv with the header `customer,total` and one row per customer with the sum of their amounts to two decimals, sorted by total descending, ties by customer name ascending."],
  fixture: new Map([["orders.tsv", ordersText]]),
  restartAfter: Option.none(),
  grade: (files) => [holds(files, "totals.csv", totalsCsv(ordersText))],
  solve: (files) => withFile(files, "totals.csv", totalsCsv(ordersText) + "\n"),
  spoil: (files) => withFile(files, "totals.csv", totalsCsv(ordersText).replace("abc,50.00\nzorg,50.00", "zorg,50.00\nabc,50.00") + "\n"),
}

// ── 11. string handling: a template with symbols in its values ──

const TEMPLATE = "Dear {{name}},\nYour plan {{plan}} renews on {{date}} for {{price}}.\n{{footer}}\nRef: {{name}}/{{plan}}\n"
const VALUES: ReadonlyArray<readonly [string, string]> = [
  ["name", "Zoë O'Brien"],
  ["plan", "Pro=Plus"],
  ["date", "2027-01-31"],
  ["price", "100% of $20 (%d off)"],
  ["footer", 'Reply "STOP" to end \\o/ — 50%'],
]
const letter = VALUES.reduce((text, [key, value]) => text.split(`{{${key}}}`).join(value), TEMPLATE)

const template: Task = {
  id: "template",
  exercises: "string handling: replacement text with symbols",
  turns: ["Fill template.txt: replace each {{key}} with its value from values.txt (one key=value per line; a value may itself contain = and other symbols, and must be copied exactly). Write the result to letter.txt."],
  fixture: new Map([["template.txt", TEMPLATE], ["values.txt", VALUES.map(([key, value]) => `${key}=${value}`).join("\n") + "\n"]]),
  restartAfter: Option.none(),
  grade: (files) => [holds(files, "letter.txt", letter)],
  solve: (files) => withFile(files, "letter.txt", letter),
  spoil: (files) => withFile(files, "letter.txt", letter.replace("100% of $20", "100 of $20")),
}

// ── 12. a helper one engine lacks: listing the tools ──

/** The host tools every episode offers (tools.ts). */
export const HOST_TOOLS = ["edit", "glob", "grep", "read", "shell", "write"] as const
/** Names a listing may add beside them: the plugin's own subagents tool, and the kernel (and its handles.* tools). */
const EXTRA_TOOLS = new Set(["subagents", "kernel"])

const toolNames = (text: string) => lines(text).map((line) => line.trim().replace(/^[-*]\s*/, "").replace(/^tools\./, "").replace(/\(.*$/, ""))

const inventory: Task = {
  id: "inventory",
  exercises: "a helper one engine lacks: listing the tools",
  turns: ["Write tools.txt listing the name of every tool you can call from inside the kernel, one name per line, sorted alphabetically."],
  fixture: new Map([["README.md", "A scratch folder.\n"]]),
  restartAfter: Option.none(),
  grade: (files) =>
    Option.match(textOf(files, "tools.txt"), {
      onNone: () => [check("tools.txt", false, "tools.txt is missing")],
      onSome: (text) => {
        const names = toolNames(text)
        const missing = HOST_TOOLS.filter((name) => !names.includes(name))
        const unknown = names.filter((name) => !HOST_TOOLS.some((tool) => tool === name) && !EXTRA_TOOLS.has(name) && !name.startsWith("handles."))
        return [
          check("every tool", missing.length === 0, `missing: ${missing.join(", ")}`),
          check("no other name", unknown.length === 0, `unknown: ${unknown.join(", ")}`),
          check("sorted", JSON_TEXT(names) === JSON_TEXT(Arr.sort(names, Order.String)), names.join(", ")),
        ]
      },
    }),
  solve: (files) => withFile(files, "tools.txt", HOST_TOOLS.join("\n") + "\n"),
  spoil: (files) => withFile(files, "tools.txt", HOST_TOOLS.filter((name) => name !== "grep").join("\n") + "\n"),
}

export const TASKS: ReadonlyArray<Task> = [sumCsv, rename, parallel, keepValue, recover, longOutput, background, restart, jsonDeps, transform, template, inventory]
