// A host that dies under its worker (obligation W18): it starts the worker,
// runs a cell that computes forever, prints the worker's pid and exits
// without stopping it. argv: the worker command as JSON, then the cell source.
import { isReady, start, type Command } from "./driver.ts"

const [command, source] = process.argv.slice(2)
if (command === undefined || source === undefined) throw new Error("usage: orphan.fixture.ts <command json> <source>")
const worker = start(JSON.parse(command) as Command, process.cwd())
await worker.take(isReady)
worker.send({ type: "evaluate", id: "spin", token: "spin", source, tools: [], withheld: [] })
await new Promise((resolve) => setTimeout(resolve, 200))
process.stdout.write(`${worker.pid}\n`, () => process.exit(0))
