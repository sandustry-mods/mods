# Sandustry Save Doctor

Finds story softlocks in a Sandustry save file and repairs them. Runs entirely in the
browser — the save is never uploaded anywhere, and the page works offline once loaded.

**→ [Open the tool](https://sandustry-mods.github.io/mods/save-doctor/)**

## The problem it solves

Some story steps carry a `blocksFactoryLevel` flag. When such a step becomes active the
game pins `store.factoryLevelCap` to your current factory level, and clears it again when
the step completes — your effective tier is `min(viability.level, factoryLevelCap)`.

If a step is recorded as completed but the cap is never released, you get a dead end: the
story asks you to reach the next tier, and the leftover cap makes that impossible. The
tech-tree unlock button is disabled by the same condition, so there is no way out from
inside the game.

That is the case this tool was built for, and the checks generalise to the other ways the
story state can desync.

## What it checks

| Check | Severity | Auto-fix |
|---|---|---|
| `factory-cap-orphan` — factory level capped by a step that is no longer active | critical | yes |
| `current-step-already-completed` — active step is also listed as completed | critical | yes |
| `story-has-no-current-step` — no active step while an auto-advancing one is pending | critical | yes |
| `completed-steps-gap` — a later step is done while an earlier one is not | warning | no, by design |
| `legacy-step-ids` — step ids from an older build | info | no (the game migrates them) |
| `legacy-blocking-field` — leftover `factoryLevelBlockingStepId` | info | yes |

Every finding shows the raw evidence from your save, and every repair shows the exact
field-level diff before you download anything.

## Scope

Only story-lock state is touched. Resources, tech, structures, achievements and
`store.integrity` are left exactly as they were — this is a lock remover, not a cheat tool.

## How a save file is laid out

```
{"id":"…","worldName":"…","seed":"…","factoryLevel":4,…}\n   ← one line of JSON metadata
<gzip stream>                                              ← the full game state
```

The gzip body decodes to `{ store, wall, matrix, shadow, authorization }`; story state
lives in `store.mods.storyProgression`.

Save locations:

- Windows — `%APPDATA%\sandustry\saves\`
- macOS — `~/Library/Application Support/sandustry/saves/`
- Linux — `~/.config/sandustry/saves/`

Steam Cloud keeps parallel copies as `.cloudsave` under
`userdata/<steamid>/2764460/remote/`. Close the game before replacing a save, and keep the
original around — Cloud may sync its own copy back over yours on next launch.

## Development

`engine.js` holds all the detection logic as pure functions over a decompressed `store`;
the page and the tests both load it, so there is one implementation to trust.

From the repository root:

```sh
npm run test:save-doctor                              # rule-level cases, no game files needed
node docs/save-doctor/test.mjs path/to/some.save …    # run the real analysis over actual saves
python3 -m http.server 8777 -d docs/save-doctor       # serve the page locally
```

The step table in `engine.js` is transcribed from `dist/js/bundle.js` inside the game's
`app.asar` (the `storyProgression` mod's `setSteps` call), including the `blocksFactoryLevel`
and `manualTriggerOnly` flags the rules depend on. When the game adds story steps, that
table is what needs updating.

Verified against game versions 0.5.2 and 0.5.3.

## Contributing a broken save

If the tool says your save is clean but the game is still stuck, that is a case worth
having: open an issue describing what you expected to happen next, and attach the save.

Not affiliated with the Sandustry team.
