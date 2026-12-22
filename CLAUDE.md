# Control

The FJFF Discord/RCON bridge bot (package name `rconmanager`), one file:
`index.js`, plain CommonJS JavaScript. Shared repo of the Factorio-Just-For-Fun
GitHub org; works together with the scenario in `../scenario`.

What it does, per server in `settings.json`:

- Relays chat both ways: tails the server log for game chat, joins, leaves,
  kicks and bans, and sends Discord messages into the game over RCON.
- Console channel: posts the server's reply to each command; who may run
  commands is limited by `consoleAllowedRoles` / `consoleAllowedUsers`.
- Discord commands `?online`, `?stats <player>`, `?playtime <player>`,
  `?top [stat]` (saved statistics from MongoDB).
- Scenario servers only: reads `ext/datastore.out` and answers player-data
  requests from MongoDB with `/interface Datastore.ingest(...)`, saves what the
  scenario sends; posts `ext/moderation.out` (reports, jails, unjails, script
  errors) to the console channel. Read positions are kept in `state/` (gitignored), and read
  files are rotated to `<file>.old` once they pass `datastoreRotateBytes`.

## Run and check

```sh
npm install
cp settings.json.example settings.json   # then fill in real values; never commit it
node index.js
npm test                                 # datastore tests, and the contract check with the scenario
```

`test/bot.js` loads `index.js` with made-up settings and fakes for RCON and
MongoDB. `test/contract.test.js` runs the scenario's real code (`lua` and
`../scenario/tests/contract.lua`) against the bot, so a format that changes in
one repo only fails here and in CI. Discord handling has no tests, and running
the bot needs a Discord token, MongoDB and RCON access. `settings.json.example`
documents every key.

## settings.json

- Top level: `discordToken`, `database` (`host` URI, `database`, `collection`),
  `consoleAllowedRoles`, `consoleAllowedUsers`, optional `stateDirectory` and
  `datastoreRotateBytes`.
- `servers` maps a display name to `host`, `port`, `password`, `chatChannel`,
  `consoleChannel`, `log`, and for scenario servers `scenario: true`,
  `datastore` and optional `moderation` (default: next to the datastore file).
- Ports are strings in the deployed file (`index.js` converts with `Number()`);
  keep them strings. `port` is the RCON port, not the game port.
- `scenario` decides between the two server kinds: scenario servers get chat
  via `/sc game.print(...)` plus the datastore and moderation feeds; vanilla
  servers get plain RCON text (no `/sc`, which would disable achievements).

## Hosting and deploy

- Runs on a Pelican-panel container, image Node 23. Code and dependencies must
  work on Node 23, which gates dependency upgrades.
- The container has no git, so the panel's auto-update never runs. Deploys are
  manual file uploads. The deployed files have drifted from the repo before, so
  diff the deployed files against the repo before uploading anything.
  For the procedure, see the fjff-deploy skill.
- Egg quirk: the startup script always runs `ts-node --esm` (its `*.js` check
  never matches), which is why `typescript` and `ts-node` are pinned. Note:
  commit fecca07 removed both from package.json as unused; restore the pins
  before the next deploy unless the startup command has been fixed.
- The egg's `NODE_PACKAGES` makes every boot `npm install` discord.js, mongodb,
  rcon-client and tail, which rewrites their ranges in the container's
  package.json. Don't treat that drift as a repo change.

## Conventions

- Strings sent to the game go through `escapeString` (quotes become `\034` /
  `\039`, because `/interface` pre-parses `"..."`) and chat through
  `stripRichText`; keep these in step with the scenario's command parsing and
  `sanitize_chat_string`.
- Worlds keep the scenario version they were created with, so the bot must work
  with old scenarios too. New ones tag each request (the tag is sent back with
  the answer) and ask again until the data loads; old ones send no tag, ask once
  and load a second answer over the running session, so a request that may have
  reached the game is never repeated.
- File formats shared with the scenario (`datastore.out`, `moderation.out`,
  `Datastore.ingest`) change in both repos together.
- Commit subjects are short imperatives describing the change.
