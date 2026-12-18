// A fake `ssh` for the box endpoint's real ssh seams (cmd/pool/box-endpoint/ssh.ts): the "box" is a scratch HOME on
// this machine (POOL_BOX_HOME), and the box's port (the grant's, 18080) is POOL_BOX_PORT here.
//   ssh -F <gateway> -o BatchMode=yes instabox-<box> <command>   runs <command> in sh with HOME the box's.
//   ssh -F <config> ... -R 127.0.0.1:<boxPort>:127.0.0.1:<homePort> box-endpoint 'cat >/dev/null'
//                                                                 forwards POOL_BOX_PORT to <homePort> until stdin ends.
// Nothing leaves this machine.
const home = process.env.POOL_BOX_HOME ?? "/nonexistent/pool-box-home"
const boxPort = process.env.POOL_BOX_PORT ?? "0"
const args = process.argv.slice(2)
const forward = args.find((arg) => /^127\.0\.0\.1:\d+:127\.0\.0\.1:\d+$/.test(arg))
const local = (text: string) => text.replaceAll("127.0.0.1:18080", `127.0.0.1:${boxPort}`)

if (forward !== undefined) {
  const homePort = Number(forward.split(":")[3])
  type Pair = { peer?: import("bun").Socket<Pair>; pending: Array<Uint8Array> }
  Bun.listen<Pair>({
    hostname: "127.0.0.1",
    port: Number(boxPort),
    socket: {
      open: (inner) => {
        inner.data = { pending: [] }
        Bun.connect<Pair>({
          hostname: "127.0.0.1",
          port: homePort,
          socket: {
            open: (outer) => {
              outer.data = { peer: inner, pending: [] }
              inner.data.peer = outer
              for (const chunk of inner.data.pending) outer.write(chunk)
            },
            data: (outer, chunk) => void outer.data.peer?.write(chunk),
            close: (outer) => outer.data.peer?.end(),
            error: (outer) => outer.data.peer?.end(),
          },
        }).catch(() => inner.end())
      },
      data: (inner, chunk) => {
        if (inner.data.peer === undefined) inner.data.pending.push(new Uint8Array(chunk))
        else inner.data.peer.write(chunk)
      },
      close: (inner) => inner.data.peer?.end(),
      error: (inner) => inner.data.peer?.end(),
    },
  })
  await Bun.stdin.text()
  process.exit(0)
}

const command = local(args.at(-1) ?? "true")
const input = await Bun.stdin.text()
const ran = Bun.spawnSync(["sh", "-c", command], { env: { ...process.env, HOME: home }, cwd: home, stdin: new TextEncoder().encode(input) })
process.stdout.write(ran.stdout)
process.stderr.write(ran.stderr)
process.exit(ran.exitCode ?? 1)
