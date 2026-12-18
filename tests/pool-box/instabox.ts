// A fake `instabox`: `instabox ssh-config <box>` prints a gateway config naming this machine (tests/pool-box/ssh.ts
// is the ssh that reads it); anything else fails.
const [command, box] = process.argv.slice(2)
if (command !== "ssh-config" || box === undefined) process.exit(2)
process.stdout.write(`Host instabox-${box}\n  HostName 127.0.0.1\n`)
