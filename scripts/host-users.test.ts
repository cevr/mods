// Two users of one host never share a port or a name on the digest's page, and a host's first user's entries are the
// ones daily wrote before a host could name a second.
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import * as Digest from "../mods/digest/http/listener.ts"
import { DEFAULT_PORT as MAIL_PORT } from "../mods/mail/peer.ts"
import { settingsFor } from "../mods/update/process/install.ts"
import { digestHealthUrl } from "../mods/update/settings.ts"
import * as Daily from "./daily.ts"
import { FLEET, poolEntry } from "./host-settings.ts"

/** A host's first user: any user its `FLEET` entry does not name. */
const FIRST = "first-user"
const TAILSCALE = "100.64.0.2"

const DigestWritten = Schema.Struct({ options: Schema.Struct({ port: Schema.optionalKey(Schema.Number), name: Schema.String, peers: Schema.Array(Schema.Unknown) }) })
const MailWritten = Schema.Struct({ options: Schema.Struct({ listen: Schema.Struct({ hostname: Schema.String, port: Schema.optionalKey(Schema.Number) }) }) })

/** What `user`'s server on `host` binds and is called, from the entries daily writes: an absent port is the plugin's default. */
const takes = (host: string, user: string) => {
  const digest = Schema.decodeUnknownSync(DigestWritten)(Daily.digestEntry("/d", { host, user })).options
  const mail = Schema.decodeUnknownSync(MailWritten)(Daily.mailEntry("/m", { host, user, tailscale: TAILSCALE })).options.listen
  return {
    digest: Option.getOrElse(Option.fromUndefinedOr(digest.port), () => Digest.PORT),
    mail: Option.getOrElse(Option.fromUndefinedOr(mail.port), () => MAIL_PORT),
    name: digest.name,
  }
}

/** The update's settings daily writes for `user` on `host`. */
const updates = (host: string, user: string) => Daily.hostSettings("/h", "/fork", { checkout: "/repo", host, user })

/** Every user of a host: its first, and each its entry names. */
const usersOf = (host: string): ReadonlyArray<string> => [FIRST, ...Option.match(Option.fromUndefinedOr(FLEET.get(host)), { onNone: () => [], onSome: (member) => [...member.users.keys()] })]

const JsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The digest, mail and update entries' text for each host, as daily wrote them when a host had one user. */
const BEFORE: ReadonlyArray<readonly [host: string, digest: string, mail: string, settings: string]> = [
  ["cristians-macbook-pro", '{"package":"/d","options":{"timezone":"America/Montreal","tailnetRead":"member","tailnetWrite":"member-except-hosts","agentHosts":["bite-cristian","bite-cristian-hel","cristians-macbook-pro-rex"],"excludedDevices":["lenovo-rescue"],"name":"macbook","peers":[{"name":"workbox","host":"bite-cristian"},{"name":"hel","host":"bite-cristian-hel"}]}}', '{"package":"/m","options":{"listen":{"hostname":"100.64.0.2"}}}', '{"host":"cristians-macbook-pro","checkout":"/repo","fork":"/fork","bun":"/bun","launcher":"/l","resident":"/r","record":"/s/opencode/installed.json","config":["/h/.config/opencode/opencode.json","/h/.config/opencode/cli.json"],"notice":"/s/opencode-daily/upstream.json","state":"/s/opencode-update"}'],
  ["bite-cristian", '{"package":"/d","options":{"timezone":"America/Montreal","tailnetRead":"member","tailnetWrite":"member-except-hosts","agentHosts":["cristians-macbook-pro","bite-cristian-hel","cristians-macbook-pro-rex"],"excludedDevices":["lenovo-rescue"],"name":"workbox","peers":[{"name":"macbook","host":"cristians-macbook-pro"},{"name":"hel","host":"bite-cristian-hel"}]}}', '{"package":"/m","options":{"listen":{"hostname":"100.64.0.2"}}}', '{"host":"bite-cristian","checkout":"/repo","fork":"/fork","bun":"/bun","launcher":"/l","resident":"/r","record":"/s/opencode/installed.json","config":["/h/.config/opencode/opencode.json","/h/.config/opencode/cli.json"],"notice":"/s/opencode-daily/upstream.json","state":"/s/opencode-update"}'],
  ["bite-cristian-hel", '{"package":"/d","options":{"timezone":"America/Montreal","tailnetRead":"member","tailnetWrite":"member-except-hosts","agentHosts":["cristians-macbook-pro","bite-cristian","cristians-macbook-pro-rex"],"excludedDevices":["lenovo-rescue"],"name":"hel","peers":[{"name":"macbook","host":"cristians-macbook-pro"},{"name":"workbox","host":"bite-cristian"}]}}', '{"package":"/m","options":{"listen":{"hostname":"100.64.0.2"}}}', '{"host":"bite-cristian-hel","checkout":"/repo","fork":"/fork","bun":"/bun","launcher":"/l","resident":"/r","record":"/s/opencode/installed.json","config":["/h/.config/opencode/opencode.json","/h/.config/opencode/cli.json"],"notice":"/s/opencode-daily/upstream.json","state":"/s/opencode-update"}'],
]

describe("the users of one host", () => {
  test("any two of a host's users differ in the digest page's port, the mail listener's port and the digest's name, and no port serves both", () => {
    for (const host of FLEET.keys()) {
      const all = usersOf(host).map((user) => takes(host, user))
      expect([host, new Set(all.map((each) => each.name)).size]).toEqual([host, all.length])
      expect([host, new Set(all.flatMap((each) => [each.digest, each.mail])).size]).toEqual([host, 2 * all.length])
    }
  })

  test("a page's name is one user's across the whole fleet", () => {
    const names = [...FLEET.keys()].flatMap((host) => usersOf(host).map((user) => takes(host, user).name))
    expect(new Set(names).size).toBe(names.length)
  })

  test("no two users of the fleet are one host to the pool's peers, which would lend both one lease", () => {
    const PoolWritten = Schema.Struct({ options: Schema.Struct({ fleet: Schema.Struct({ host: Schema.String }) }) })
    const names = [...FLEET.keys()].flatMap((host) => usersOf(host).map((user) => Schema.decodeUnknownSync(PoolWritten)(poolEntry("/p", "/g", { host, user })).options.fleet.host))
    expect(new Set(names).size).toBe(names.length)
    expect([...FLEET.keys()].map((host) => Schema.decodeUnknownSync(PoolWritten)(poolEntry("/p", "/g", { host, user: FIRST })).options.fleet.host)).toEqual([...FLEET.keys()])
  })

  test("a host's first user's entries are the ones daily wrote before, byte for byte", () => {
    expect(BEFORE.map(([host]) => host)).toEqual([...FLEET.keys()])
    for (const [host, digest, mail, settings] of BEFORE) {
      expect(JsonText(Daily.digestEntry("/d", { host, user: FIRST }))).toBe(digest)
      expect(JsonText(Daily.mailEntry("/m", { host, user: FIRST, tailscale: TAILSCALE }))).toBe(mail)
      expect(JsonText(settingsFor({ host, home: "/h", state: "/s", checkout: "/repo", fork: "/fork", bun: "/bun", resident: "/r", launcher: "/l" }))).toBe(settings)
      expect(Object.keys(updates(host, FIRST))).not.toContain("digestPort")
    }
  })

  test("the update's digest probe asks the port the same user's digest entry binds", () => {
    for (const host of FLEET.keys())
      for (const user of usersOf(host)) expect([host, user, digestHealthUrl(updates(host, user))]).toEqual([host, user, `http://127.0.0.1:${takes(host, user).digest}/health`])
  })

  test("hel's user bite: digest on 8241, mail on 4197, named hel-bite, and no peers, which its page would look for on its own port", () => {
    expect(takes("bite-cristian-hel", "bite")).toEqual({ digest: 8241, mail: 4197, name: "hel-bite" })
    expect(Schema.decodeUnknownSync(DigestWritten)(Daily.digestEntry("/d", { host: "bite-cristian-hel", user: "bite" })).options.peers).toEqual([])
  })

  test("a user name is one of its own host's only: bite elsewhere, or a name such as constructor, is that host's first user", () => {
    for (const [host, user] of [["bite-cristian", "bite"], ["cristians-macbook-pro", "bite"], ["bite-cristian-hel", "constructor"], ["bite-cristian-hel", ""]] as const)
      expect(takes(host, user)).toEqual(takes(host, FIRST))
    expect(Daily.digestEntry("/d", { host: "ci-runner", user: "bite" })).toBe("/d")
    expect(Daily.mailEntry("/m", { host: "ci-runner", user: "bite", tailscale: TAILSCALE })).toBe("/m")
  })
})
