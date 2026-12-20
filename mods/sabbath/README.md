# Sabbath

The Sabbath rest at the configured place: from 15 minutes before Friday's sunset to 15 minutes after Saturday's
sunset (`BEFORE_MS` and `AFTER_MS` in `decider/sabbath.ts`, the one definition every mod shares). No agent work
starts over the rest. At rest start, a turn still running is interrupted within a minute (recorded as interrupted by
the Sabbath, not failed) and continues by itself at rest end. One hour before the rest starts (75 minutes before
Friday's sunset) every active root session — one with a turn in the last 24 hours or a running child — gets one
notice through the wakes' `notify` mode, which starts no turn; the notice is kept once per session per week across
server restarts.

## Options

The plugin's OpenCode config entry carries the place:

```json
{
  "plugins": [
    { "package": "mods/sabbath", "options": { "name": "Knowlton, QC", "lat": 45.2167, "lon": -72.5167, "timeZone": "America/Toronto" } }
  ]
}
```

The same fields under a `place` key are accepted. Every field is validated by the `Place` schema in
`decider/sabbath.ts` (`name` non-empty, `lat` in [-90, 90], `lon` in [-180, 180], `timeZone` an IANA time zone).
Absent options mean Knowlton, QC. A malformed place stops the plugin at load and names the field; it never falls
back silently.

Every consumer reads the place through `currentPlace()` from `@dotfiles/decider/sabbath`: the plugin configures it
once at load with `configurePlace`, and a process without the server plugin reads the same plugin options from the
opencode config (the module's tree config, the executable's adjacent tree config, `OPENCODE_CONFIG`, or the host's
XDG config). No consumer holds its own default place.
