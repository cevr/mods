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

const DigestWritten = Schema.Struct({ options: Schema.Struct({ port: Schema.optionalKey(Schema.Number), name: Schema.String, peers: Schema.Array(Schema.Struct({ name: Schema.String, host: Schema.String, port: Schema.optionalKey(Schema.Number) })) }) })
const PoolWritten = Schema.Struct({ options: Schema.Struct({ fleet: Schema.Struct({ host: Schema.String, peers: Schema.Array(Schema.Struct({ name: Schema.String, ssh: Schema.String })) }) }) })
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

/** The pages `user`'s digest on `host` names, as daily writes them. */
const digestPeers = (host: string, user: string) => Schema.decodeUnknownSync(DigestWritten)(Daily.digestEntry("/d", { host, user })).options.peers

/** `user`'s pool on `host` as daily writes it: its name to its peers, and the peers it reads. */
const pool = (host: string, user: string) => Schema.decodeUnknownSync(PoolWritten)(poolEntry("/p", "/g", { host, user })).options.fleet

/** Every server of the fleet: one for each user of each host. */
const SERVERS = [...FLEET.keys()].flatMap((host) => usersOf(host).map((user) => ({ host, user, ...takes(host, user) })))

const JsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The digest, mail and update entries' text for each host's first user. The Mac and hel name each other as they did when a host had one user: no port. */
const BEFORE: ReadonlyArray<readonly [host: string, digest: string, mail: string, settings: string]> = [
  ["cristians-macbook-pro", '{"package":"/d","options":{"timezone":"America/Montreal","tailnetRead":"member","tailnetWrite":"member-except-hosts","agentHosts":["bite-cristian-hel","cristians-macbook-pro-rex"],"excludedDevices":["lenovo-rescue"],"name":"macbook","peers":[{"name":"hel","host":"bite-cristian-hel"},{"name":"hel-bite","host":"bite-cristian-hel","port":8241}]}}', '{"package":"/m","options":{"listen":{"hostname":"100.64.0.2"}}}', '{"host":"cristians-macbook-pro","checkout":"/repo","fork":"/fork","bun":"/bun","launcher":"/l","resident":"/r","record":"/s/opencode/installed.json","config":["/h/.config/opencode/opencode.json","/h/.config/opencode/cli.json"],"notice":"/s/opencode-daily/upstream.json","state":"/s/opencode-update"}'],
  ["bite-cristian-hel", '{"package":"/d","options":{"timezone":"America/Montreal","tailnetRead":"member","tailnetWrite":"member-except-hosts","agentHosts":["cristians-macbook-pro","cristians-macbook-pro-rex"],"excludedDevices":["lenovo-rescue"],"name":"hel","peers":[{"name":"macbook","host":"cristians-macbook-pro"}]}}', '{"package":"/m","options":{"listen":{"hostname":"100.64.0.2"}}}', '{"host":"bite-cristian-hel","checkout":"/repo","fork":"/fork","bun":"/bun","launcher":"/l","resident":"/r","record":"/s/opencode/installed.json","config":["/h/.config/opencode/opencode.json","/h/.config/opencode/cli.json"],"notice":"/s/opencode-daily/upstream.json","state":"/s/opencode-update"}'],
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
    const names = [...FLEET.keys()].flatMap((host) => usersOf(host).map((user) => pool(host, user).host))
    expect(new Set(names).size).toBe(names.length)
    expect([...FLEET.keys()].map((host) => pool(host, FIRST).host)).toEqual([...FLEET.keys()])
  })

  test("a host's first user's entries, byte for byte: every plugin on its default port, and a port only on the peer whose page is on another", () => {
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

  /** What daily writes for each server: its pool's name and peers, its digest's page and peers (no port: the reader's own), and its mail listener's port. A mail peer is paired by hand (cmd/mail/pair.ts), so no entry names one. */
  const WRITTEN = [
    {
      server: "the Mac",
      host: "cristians-macbook-pro",
      user: FIRST,
      pool: { host: "cristians-macbook-pro", peers: [{ name: "hel", ssh: "bite-hel" }, { name: "hel-bite", ssh: "bite-workbox" }] },
      takes: { digest: 8240, mail: 4196, name: "macbook" },
      digestPeers: [{ name: "hel", host: "bite-cristian-hel" }, { name: "hel-bite", host: "bite-cristian-hel", port: 8241 }],
    },
    {
      server: "hel",
      host: "bite-cristian-hel",
      user: FIRST,
      pool: { host: "bite-cristian-hel", peers: [{ name: "macbook", ssh: "cvr@cristians-macbook-pro" }] },
      takes: { digest: 8240, mail: 4196, name: "hel" },
      digestPeers: [{ name: "macbook", host: "cristians-macbook-pro" }],
    },
    {
      server: "hel as its user bite",
      host: "bite-cristian-hel",
      user: "bite",
      pool: { host: "bite-cristian-hel-bite", peers: [{ name: "macbook", ssh: "cvr@cristians-macbook-pro" }] },
      takes: { digest: 8241, mail: 4197, name: "hel-bite" },
      digestPeers: [{ name: "macbook", host: "cristians-macbook-pro", port: 8240 }],
    },
  ]
  for (const each of WRITTEN)
    test(`the pool, digest and mail entries of ${each.server}`, () => {
      expect(pool(each.host, each.user)).toEqual(each.pool)
      expect(takes(each.host, each.user)).toEqual(each.takes)
      expect(digestPeers(each.host, each.user)).toEqual(each.digestPeers)
    })

  test("law: pools read each other or not at all: each peer an entry names is one server of the fleet, and that server's entry names the reader", () => {
    for (const reader of SERVERS)
      for (const peer of pool(reader.host, reader.user).peers) {
        const read = SERVERS.filter((each) => each.name === peer.name)
        expect([reader.name, peer.name, read.length]).toEqual([reader.name, peer.name, 1])
        for (const each of read) expect([each.name, pool(each.host, each.user).peers.map((back) => back.name)]).toEqual([each.name, expect.arrayContaining([reader.name])])
      }
  })

  test("law: every server of the fleet is read by another's pool, so a further user is never left out of the leases", () => {
    const read = new Set(SERVERS.flatMap((reader) => pool(reader.host, reader.user).peers.map((peer) => peer.name)))
    expect(read).toEqual(new Set(SERVERS.map((each) => each.name)))
  })

  test("law: digest pages name each other or not at all, each where it listens: a peer is one server on another host, looked for on the port that server's page binds", () => {
    for (const reader of SERVERS)
      for (const peer of digestPeers(reader.host, reader.user)) {
        const found = SERVERS.filter((each) => each.name === peer.name)
        expect([reader.name, peer.name, found.length]).toEqual([reader.name, peer.name, 1])
        for (const each of found) {
          expect([reader.name, peer.host]).toEqual([reader.name, each.host])
          expect(each.host).not.toBe(reader.host)
          // The plugin's own rule: a peer with no port is on the reader's.
          expect([reader.name, each.name, Option.getOrElse(Option.fromUndefinedOr(peer.port), () => reader.digest)]).toEqual([reader.name, each.name, each.digest])
          expect(digestPeers(each.host, each.user).map((back) => back.name)).toContain(reader.name)
        }
      }
  })

  test("a user name is one of its own host's only: bite elsewhere, or a name such as constructor, is that host's first user", () => {
    for (const [host, user] of [["cristians-macbook-pro", "bite"], ["bite-cristian-hel", "constructor"], ["bite-cristian-hel", ""]] as const)
      expect(takes(host, user)).toEqual(takes(host, FIRST))
    for (const host of ["ci-runner", "bite-cristian"]) {
      expect(Daily.digestEntry("/d", { host, user: "bite" })).toBe("/d")
      expect(Daily.mailEntry("/m", { host, user: "bite", tailscale: TAILSCALE })).toBe("/m")
    }
  })
})
