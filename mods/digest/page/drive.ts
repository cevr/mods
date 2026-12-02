// The built page in happy-dom, for drafts.test.ts: its question rows on a view this script serves through fetch, his
// typing into one question's own-answer field, then new views (the same questions again, then reordered with one
// added), each delivered as a return to the tab delivers it. Prints what each question's field shows after each step,
// as one JSON line. Nothing reaches a network or a digest: /view.json and /paired.json are answered here.
//
//   bun drive.ts <built page's JS>      (run in this folder, so happy-dom resolves from its node_modules)
import { GlobalRegistrator } from "@happy-dom/global-registrator"

GlobalRegistrator.register({ url: "http://127.0.0.1:8291/?p=harbor", width: 1400, height: 900 })
document.body.innerHTML = '<main id="main"></main>'

const question = (id: string, subject: string, t: number) => ({
  id,
  kind: "needs",
  level: "need",
  subject,
  body: `${subject}?`,
  t,
  units: [],
  ask: { ref: `ref-${id}`, options: ["yes", "no"], assume: "yes" },
  open: true,
  unread: false,
  pinned: true,
  when: "just now",
})
const A = question("question:s:qa", "Which port", 3)
const B = question("question:s:qb", "Which theme", 2)
const C = question("question:s:qc", "Keep the cache", 1)
const viewOf = (inbox: ReadonlyArray<ReturnType<typeof question>>) => ({
  v: 1,
  now: 10,
  zone: "UTC",
  nowLabel: "now",
  since: 1,
  spans: [],
  projects: [{ id: "harbor", name: "Harbor", defaultName: "Harbor", where: "~/harbor", level: "need", headline: "", unread: 0, needs: inbox.length, inbox, cut: 10, later: [], marks: [] }],
})
// Each view is built afresh, as each answer of the server is parsed afresh: equal messages, new objects.
const VIEWS = [() => viewOf([A, B]), () => viewOf([A, B]), () => viewOf([B, C, A])]
let at = 0
let asked = 0

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith("view.json")) {
    asked += 1
    return json(VIEWS[at]!())
  }
  if (url.endsWith("paired.json")) return json({ answers: true })
  return json({})
}) as typeof fetch

const settle = async (ready: () => boolean, what: string) => {
  for (let tries = 0; tries < 200; tries += 1) {
    if (ready()) return await new Promise((done) => setTimeout(done, 50))
    await new Promise((done) => setTimeout(done, 10))
  }
  throw new Error(`drive.ts: ${what} did not come within 2 s`)
}
const field = (id: string) => document.getElementById(`r-${id}`)?.closest(".msg")?.querySelector("textarea") ?? undefined
const shown = (ids: ReadonlyArray<string>) => Object.fromEntries(ids.map((id) => [id, field(id)?.value ?? null]))
const visit = async (next: number) => {
  const before = asked
  at = next
  document.dispatchEvent(new Event("visibilitychange"))
  await settle(() => asked > before, `view ${next}`)
}

await import(process.argv[2]!)
await settle(() => field(A.id) !== undefined && field(B.id) !== undefined && !field(A.id)!.disabled, "the question rows")
const typed = field(A.id)!
typed.value = "port four thousand"
typed.dispatchEvent(new InputEvent("input", { bubbles: true }))
const steps: Record<string, unknown> = { typed: shown([A.id, B.id]) }
await visit(1)
steps.refreshed = shown([A.id, B.id])
await visit(2)
steps.reordered = shown([A.id, B.id, C.id])
console.log(JSON.stringify(steps))
await GlobalRegistrator.unregister()
process.exit(0)
