# Sandustry mods — uolkx

Mods for Sandustry (Steam, full version 0.5.2), built on the game's official **Sandkit**
API. Each folder under `mods/` is one mod, loaded directly by the game.

The game reads them from `~/Library/Application Support/sandustry/mods/` (macOS) or
`%AppData%\sandustry\mods\` (Windows). This repository is the source of truth, and
`npm run sync` keeps the two in step — check it before and after a session, because the
game writes `workshop.json` on its side.

**Do not symlink the mods folder.** It looks like the obvious answer and it fails
silently-ish: the loader compares `candidate.folder` as given against a `realpath`'d
manifest path, so every mod is rejected with `manifest_outside_folder`. `validatePreview`
realpaths both sides and passes, which makes the failure look partial and confusing.
Tested, reverted, documented — do not spend the afternoon on it again.

## Mods

| folder | id | what it does | Workshop |
|---|---|---|---|
| `creative-mode` | `uolkx.creative-mode` | cheats panel, element brush, inspector | not published |
| `flow-meter` | `uolkx.flow-meter` | conveyor/filter throughput tooltip | 3783111599 |
| `power-monitor` | `uolkx.power-monitor` | energy production/consumption summary | 3783239581 |
| `extra-settings` | `uolkx.extra-settings` | exposes working but hidden graphics settings | not published |
| `thermal-power` | `uolkx.thermal-power` | electric Thermal Buffers: heat or cold, click panel, hotbar presets | 3783398003 |
| `mod-inspector` | `uolkx.mod-inspector` | load report, failures, type-id drift, Workshop dashboard, local upload | 3783397350 |
| `debug-toggle` | `uolkx.debug-toggle` | switches for the game's built-in debug tools | 3783406459 |
| `steam-turbine-mk2` | `uolkx.steam-turbine-mk2` | second-tier steam turbine, ×N energy per steam | 3783707406 |
| `atomic-age` | `uolkx.atomic-age` | nuclear chain: acid chemistry, uranium fuel cycle, reactor + turbine sections | 3784544373 |
| `map-studio` | `uolkx.map-studio` | seed-based world generator, writes .custommap and plays it | 3784669879 |
| `stuck-mouse-fix` | `uolkx.stuck-mouse-fix` | replays mouse releases the game misses, so a button cannot stay held | 3784803741 |

Keep this table current — it is the only place the Workshop ids are written down
outside each mod's own `workshop.json`.

## Atomic Age guide (`docs/atomic-age/`)

A generated page, not a hand-written one: `npm run docs:atomic-age` reads the recipe
tables, element list, reactor constants and `configSchema` straight out of the mod and
writes `docs/atomic-age/index.html` plus icons. **Never edit that HTML by hand** — rerun
the generator after changing a recipe, a density or a setting, or the guide starts lying.

Element icons are generated from each element's own colour variants. Vanilla machine
sprites are deliberately *not* copied into `docs/` — shipping the game's art on a public
page is redistributing someone else's assets, so vanilla machines are named in text only.

## Save Doctor (`docs/save-doctor/`)

Not a mod: a static page that repairs story softlocks in `.save` files, served from GitHub
Pages (`main` branch, `/docs` folder) at `https://sandustry-mods.github.io/mods/save-doctor/`.

A `.save` is one line of JSON metadata, `\n`, then a gzip stream holding
`{ store, wall, matrix, shadow, authorization }`. Story state is `store.mods.storyProgression`;
the factory-level ceiling is `store.factoryLevelCap`, set by steps flagged `blocksFactoryLevel`
and cleared when they complete. `store.factoryLevelBlockingStepId` is dead legacy.

`engine.js` holds the rules as pure functions over `store` — the page and both test files load
that one implementation. Its step table is transcribed from the `setSteps` call in the game's
`dist/js/bundle.js`; **when the game adds story steps, that table is what goes stale.** Old step
ids are migrated before any rule runs, otherwise a save from an older build looks like nothing
was ever completed and the rules fire on phantom problems.

Run `npm run test:save-doctor` after touching it. Repairs stay limited to lock state — never
touch resources, tech or `store.integrity`, or this stops being a lock remover and becomes a
cheat tool.

## Custom maps (`map-studio`)

The game ships a **complete custom-map pipeline** and hides the door to it. Worth knowing
before touching that mod, because none of it is in the mod API:

- `~/Library/Application Support/sandustry/custom_maps/<id>.custommap` is JSON: a metadata
  line, `\n`, then the full record — `{ id, name, seed, params, terrain, lights, lightsMeta,
  sensors, authorization, wall, prefabPlacements, foliageClusters, wallCracks }`. The six
  layers are **plain PNGs as data URLs**, so anything that can draw a PNG can make a world.
- Reached through `window.electron.customMaps` (`save` / `load` / `list` / `delete`), which a
  mod entry can call because it runs in the same renderer. Outside `apiVersion` — wrap it.
- Started by navigating to `?custom_map=<id>`. That path **skips procedural generation
  entirely**, which is why the mod never needs the game's own generator. Sibling params on the
  same boot mechanism: `new_game`, `seed=`, `name=`, `external_map=`.
- **`list` and `load` disagree about what identifies a map.** `custom-map-list` reads the
  metadata line of every `*.custommap` in the folder, so any filename is listed;
  `custom-map-load(id)` opens `sanitizeFileName(id) + ".custommap"`. A file whose name is not
  its own id therefore appears in the browser and then fails to open, with nothing to see but a
  dead click. The editor's download is named after the id for this reason, and
  `npm run test:map-studio` asserts it as text — the failure is otherwise invisible until
  someone tries to play.
- The game's own browse/play/delete screen exists and is gated on
  `gameConfig.customMaps.showCustomMaps`, which ships `false`. Writing it live unhides it, then
  `session.windows.customMapsScreen.open = true` + `ui.update(27)` opens it.
- **Terrain blueprint colours are a fixed table read out of the parser** — white `Empty` (and
  it records the surface height per column), `170,170,170` Stone, `0,0,255` Water, `102,204,255`
  Ice, `255,0,0` a fixture marker, alpha 0 Fog, plus a table where one colour can carry a
  background/foreground pair (`102,102,102` = open cave with a stone backdrop). Unknown colours
  are dropped silently, so an invented colour becomes a hole in the world. Keep to `PALETTE`.
- **Mods execute after terrain generation**, so a mod cannot influence the vanilla generator's
  parameters for the world being loaded. Seed alone is reachable through `?new_game&seed=`.
- The player is placed at cell **y = 200** by the new-world code, which does not consult the
  map — so a generated surface must sit below that line or the player starts inside rock.

**One generator, two copies, one test.** `docs/map-studio/generator.js` is the single
implementation: the browser editor (`docs/map-studio/index.html`) loads it directly, and the mod
carries a **verbatim copy** because an entry is compiled with `new Function` and cannot import.

```sh
node scripts/sync-map-generator.js          # re-splice the copy into the mod entry
npm run test:map-studio                     # text equality + byte-identical output + playability
```

Never edit the generator inside `mods/map-studio/main.js` — edit the file in `docs/` and re-splice.
The test is not ceremony: a share code carries only a seed and nine numbers, so two generators
disagreeing by one constant would open a *different world* on each side with nothing looking
broken. The same test also asserts every generated world is playable, which is the check that
catches a surface-maths change pushing the spawn cell into rock.

The generator is pure JS over an `ImageData`, so it runs headless: that is how the ore density and
the cave threshold were tuned, and how the relief slider was caught doing nothing on 1024 maps.

## Mouse input (`stuck-mouse-fix`)

The game holds each mouse button in a state machine at `session.input.keys`
(`MouseLeft` / `MouseMiddle` / `MouseRight`, values `Up 1, Down 2, Pressed 3,
Released 4, All 5`), pumped once per frame: `Down → Pressed`, `Released|All → Up`.
Consumers poll it — the vacuum's shoot-out reads `input.keys.MouseRight` on every
frame — so a key left at `Pressed` sprays forever.

**Press and release are not registered on the same element**: `mousedown` on the
canvas, `mouseup` on `document.body`. Three consequences worth remembering:

- **On macOS the right button sends no release event at all** — measured from a log
  of the running game. Left button: `pointerup` then `mouseup`. Right button:
  `mousedown`, `contextmenu` raised from that same press, then nothing — no
  `mouseup`, no `pointerup`, no `auxclick`, not even to a capture listener on
  `window`. **Tried and does not work:** `preventDefault()` on the right-button
  `mousedown` (the usual advice) neither suppresses `contextmenu` nor restores the
  release; cancelling `contextmenu` is what the game already does; and
  `electron-main.js` registers no `context-menu` handler, so nothing in the app is
  raising a menu. From the renderer that release is unobservable — the `buttons`
  bitmask on the next pointer event is the only mechanism, which means a release
  with the mouse perfectly still cannot be seen at all.
- The body's `mouseleave` handler resets `MouseLeft` **by name** and leaves the
  other two held. Leaving the window with the right button down sticks it.
- A release that never bubbles to `document.body` — swallowed by an overlay's
  `stopPropagation`, or reported under a different button number than the press —
  never updates anything.

`api.input.resetMouseState()` does **not** help: it only clears
`mouse.clicked/pressed/released` and never touches `input.keys`. The mod repairs it
from the DOM instead, dispatching the missing `mouseup` on `document.body`, so the
key leaves the held state through the game's own code and `released` handlers still
run. `npm run test:stuck-mouse-fix` runs the mod against a replica of those three
listeners plus the frame pump; each case also asserts the **unmodded** replica stays
stuck, which is what keeps the mod honest if a patch fixes the game.

`api.settings.get` rebuilds and clamps the whole settings object on every call —
cache the values and refresh from `settings.onChange` before reading them in a
`mousemove` handler.

## Mod structure

```
<folder>/
  modinfo.json    manifest + configSchema (settings UI)
  main.js         main-thread entry
  preview.png     required before uploading to the Workshop
  workshop.json   written by the game after publishing — never delete
```

The worker half is declared as `workerEntry` in the manifest and gets the same
`new Function("__sandkit", …)` wrapper, but only the `SandkitWorkerApi` surface -
no settings, no UI, no timers. `steam-turbine-mk2` is the one mod using it.

`patches.json`, `config/`, `assets/`, `map/` are also supported but unused here so far.

## Adding a new machine

The game's own late-game structures - steam turbine, copper mold, energy connector,
thermal relay - are built on this same public API, so `bundle.js` is the best
reference implementation available. Grep it for the structure id and read what it does.

- `structures.register({ id, name, description, categoryKey, buildModes, variants, render })`.
  Passing `name`/`description` as plain strings auto-registers the
  `structures|<id>|name` translation keys, so no manual `i18n.register` is needed.
- Render `size` is in pixels and the grid is 4 px per cell: a 16×16 sprite is a
  4×4-cell machine, which is why energy is credited at `4 * Math.floor(x / 4)`.
- Mod structures get **string** type ids, and the numeric block-grid indices are
  rebuilt from the structure list on load (`populateGridsFromStructures` runs after
  mod init), so structures do not suffer the element/matter type-id drift. What they
  do suffer: uninstalling the mod leaves built machines in the save as an unknown
  type that falls back to a plain block.
- Anything reacting to individual elements has to live in the worker - the main
  thread never sees a particle move. `events.on("element:moved", …)` **requires** a
  `{ guard: { elementType } }`; the simulation only emits the event at all when a
  handler for that type exists.
- Worker → main is `main.emitEvent(id, payload)` picked up by `events.on(id, …)`;
  custom event payloads pass through unmapped. Main → worker has no messaging, so
  push settings across a `shared.buffers` byte instead: `create()` on main at entry
  top level, `require()` in the worker. The worker entry loads after every main
  entry, and the buffer key is namespaced per mod on both sides.
- Register the structure even when the mod's `enabled` setting is off, and gate the
  behaviour instead. Skipping registration turns every already-built machine into an
  unknown type, and entries only run once per process, so re-enabling would not
  re-register even after a world reload.
- `tech.registerNode(id, definition, { parentId })` hangs research off an existing
  node and auto-places it in the first free grid slot below the parent. It throws on
  a duplicate id, a missing parent or a full row - guard it, because a failed tech
  node still leaves a working structure that simply has no way to unlock.
- For per-machine settings there is `structures.registerPlacementConfig({ structureId,
  fields })` - values land in `structure.data`, labels need translation keys for now.
  For richer UI, register an overlay in the `hotbar` slot and act on `building:placed`.
- The game's own generators get their sparks and their pulse-along-the-wire from
  `energy.addBatch`, which mods do not have. `energy.addAtCell(x, y, amount, options)`
  does read `options.onPathCharged` - so the wire pulse is available - but never calls
  `onSourceAdded`, so the effect at the machine has to be raised by hand. It returns
  the amount the network accepted, which is the right thing to gate effects on.
  Throttle the pulse: `steam-turbine-mk2` copies vanilla's 250ms between waves and a
  4-lights-per-tick budget, and its cascade lights are `priority: -1, noopIfFull: true`
  so decoration can never evict a meaningful light.

## Hard rules

**Entries are plain scripts, not modules.** The game compiles them with
`new Function("__sandkit", …)`. Top-level `await` is fine; `import`/`export` throw
`Unexpected token 'export'` and the entry silently never runs.

**Validate before launching the game.** Run it after every edit:

```sh
node scripts/validate.js              # all mods
node scripts/validate.js flow-meter   # one
```

It drives the game's own loader — `loadCandidate` for the manifest and entries,
`validatePreview` for the image — and compiles each entry through the same
`new Function` wrapper the runtime uses, which is what catches the silent syntax
failures. It also checks the `enabled`-first convention below. No game restart needed.

**Never put a function in a structure definition.** World init posts
`sandkit.mods.structures` to the simulation workers (`RegisterModStructures`), and
structured clone throws on functions. The failure is nasty: it happens *after* every mod
has logged "loaded", so the console looks clean, background triggers keep ticking, and
the game hangs forever on "Compiling shaders…" — which reads like a GPU problem, not a
mod bug. `draw` is the only function the engine strips out itself. So `tooltipHover`
must use `dataFieldMessage` / `dataFieldIconValue` (data read out of `structure.data`,
non-numeric fields passed through as-is) rather than `getTooltipData`. Same for
`mods.elements`, `terrains` and `matters` — data only. Cost one debugging session;
isolate this class of bug by moving the mod folder out, not by `enabled: false`, since
elements and structures register regardless.

**Gate UI on the scene.** Injected UI lives in the `global` overlay slot, which draws
above the main menu too, and stays mounted after leaving a world. Check
`api.scene.getActive()` (`MainMenu=1, Intro=2, Deploy=3, Game=4`) and write it as a
hide-list, never a show-list — a wrong guess must not blank the UI everywhere.

**Every mod has an `enabled` setting** as the first `configSchema` field, gating all
behaviour. The game has no built-in way to disable a mod without unsubscribing, so this
is a shared convention (documented in `~/sandustry-mod-settings-guide.md`). A mod only
appears in Options → Mods if it declares a non-empty `configSchema`.

**Never silence critical registrations.** `energy.registerType`, `structures.register`,
`addProcessor` and event subscriptions cannot be undone at runtime, and `addProcessor`
throws when the structure already has periodic processing. Wrapping these in a quiet
`safe()` hid a total failure once — log loudly instead.

## Style

- Comments explain *why*, especially where the game's behaviour is surprising; the
  reason a Thermal Buffer is a `conductor` and not `storage` is worth a sentence.
- State the honest limits in the Workshop description. Estimates are labelled as
  estimates, and known gaps get a `KNOWN LIMITATIONS` section.
- Descriptions must match the code — after reworking `thermal-power` its description
  still advertised a setting that no longer existed.

## Publishing

Upload from the game: **Mods → Local → Upload**. It reads `name`, `description` and
`version` (as the change note) straight from `modinfo.json`, requires `preview.png`, and
creates new items as **Unlisted** — visibility has to be switched to Public manually on
the Workshop page. Bump `version` before re-uploading an existing mod. New items take a
while to appear in Workshop listings; the direct link works immediately.

**Editing the title on the Workshop page does not stick.** Two items carry hand-edited
titles that `modinfo.json` does not know about — `thermal-power` is listed as *Electric
Thermal Buffers UPDATED* and `stuck-mouse-fix` as *Stuck Mouse Button Fix MacOS*. The
next upload reads `name` from the manifest and silently reverts both. If a suffix is
meant to stay, it belongs in `modinfo.json`; if it was a one-off shout, expect to lose it.

**The Workshop copy drifts from the repo, and nothing warns you.** As of 2026-08-17 the
live listing for `stuck-mouse-fix` is **0.2.0** while the repo is at 0.3.0 — and 0.2.0's
description still advertises cancelling the right-button press as the fix for the cause,
which 0.3.0 documents as measured and *not working*. A stale description is worse than an
old build: it is instructions to do the wrong thing. Checking is one line — fetch
`https://steamcommunity.com/sharedfiles/filedetails/?id=<id>` and grep it for a sentence
from the current description.

## Reference

- `~/sandkit.d.ts` — typed API surface (284 main + 88 worker methods)
- `~/sandustry-mod-settings-guide.md` / `-ru.md` — settings + `enabled` convention
- `~/sandustry-steam-guide.txt` — unlocking the game's built-in debug menu
