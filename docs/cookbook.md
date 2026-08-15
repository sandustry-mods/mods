# Cookbook

[Русский](cookbook.ru.md)

"I want to do X" → working code that already does it, and the trap that comes with it.

Every reference here points at a mod in this repository that is maintained and shipped, not at a snippet written for a tutorial. If the API changes, these move with it.

Start from [`examples/starter`](../examples/starter) for the skeleton. For what the API contains at all, and what it refuses to do, see the [surface map](https://sandustry-mods.github.io/sandkit-surface-map/).

---

## The four things every mod needs

**Entries are scripts, not modules.** The game compiles `main.js` with `new Function("__sandkit", …)` inside an async IIFE. Top-level `await` works and `sandkit` is in scope, but a single `import` or `export` throws `Unexpected token 'export'` — and the mod appears in the list, does nothing, and says nothing.

**Declare settings or stay invisible.** A mod appears in Options → Mods only if `configSchema` is non-empty. Field types are `number`, `boolean` and `choice`; there is no free-text field, and the loader rejects the whole manifest if you try.

**Make `enabled` the first setting.** The game cannot switch a mod off without unsubscribing. Every mod here fills that gap the same way. → [the proposal](settings-and-enable-convention.md)

**Validate before launching.** `npm run validate` drives the game's own loader. It catches the silent failures — the ones where nothing appears and nothing is logged.

---

## Draw a panel

→ [`mods/power-monitor/main.js`](../mods/power-monitor/main.js) — the whole shape: a component, a poll timer, both gates.

```js
const React = sandkit.react;
const h = React.createElement;
const dispose = api.ui.inject("my-panel", MyPanel);
```

No JSX — the file is never compiled. The game does not push updates into injected UI, so anything showing live state polls itself:

```js
React.useEffect(() => {
  const id = setInterval(() => bump((v) => v + 1), 150);
  return () => clearInterval(id);
}, []);
```

**The trap: gate on the scene, as a hide-list.** Injected UI draws above every screen including the main menu, and stays mounted after leaving a world. Suppress on scenes you positively recognise as menus. A wrong guess in a *show*-list blanks your UI everywhere; a wrong guess in a hide-list merely shows it somewhere slightly wrong. → `inGame()` in the same file.

For a panel anchored above the hotbar that refreshes on item change, `api.ui.overlays.register("hotbar", id, render)` does the bookkeeping for you.

## Draw in the world, not on the HUD

→ [`mods/thermal-power/main.js`](../mods/thermal-power/main.js) — outlines drawn around structures.

```js
const cell = api.rendering.getGridMetrics().snapGridCellSize;
api.rendering.withOverlayContext((ctx) => { /* plain canvas 2d */ });
```

Convert cells to screen with `api.rendering.getDrawPositionAtCell`. Sampling two adjacent cells gives you the current zoom without asking for it.

## Show a tooltip under the cursor

→ [`mods/flow-meter/main.js`](../mods/flow-meter/main.js)

`api.input.getMouseCellPosition()` gives the cell under the pointer; `api.structures.getAtCell`, `api.elements.getTypeAtCell` and `api.terrains.getDataAtCell` tell you what is there.

## Read and write your own settings

→ [`mods/debug-toggle/main.js`](../mods/debug-toggle/main.js) — small enough to read in one sitting.

```js
api.settings.get("fieldId");
api.settings.onChange((values) => { /* applies immediately */ });
```

Read settings at the point of use rather than caching them at load, and a toggle takes effect without a reload.

## Persist something

→ [`mods/mod-inspector/main.js`](../mods/mod-inspector/main.js) — uses both kinds, for different reasons.

```js
api.storage.set(MOD_ID, "key", value);   // travels with the save
api.storage.local.set("key", value);     // stays on this machine
```

Panel position is machine-local. Anything describing the world belongs in the save.

## Add a machine

→ [`mods/steam-turbine-mk2/main.js`](../mods/steam-turbine-mk2/main.js)

```js
await api.sprites.loadFromMod("mySprite", "sprite.png");
api.structures.register({ id, name, description, categoryKey, buildModes, variants, render });
```

Render size is in **pixels**, and a cell is 4 px — so a 16×16 sprite is a 4×4-cell machine, and that is why energy is credited at `4 * Math.floor(x / 4)`. Passing plain `name` and `description` strings registers the translation keys for you.

**The trap: uninstalling strands buildings.** Mod structures are saved under their string id. Remove the mod and the save keeps entries nothing recognises. Say so in your description.

## Put it on the power grid

→ [`mods/steam-turbine-mk2/main.js`](../mods/steam-turbine-mk2/main.js) produces, [`mods/thermal-power/main.js`](../mods/thermal-power/main.js) consumes.

```js
api.energy.registerType(id, "conductor");        // produces into the grid, stores nothing
api.energy.addAtCell(x, y, amount, options);     // returns what the network accepted
api.energy.consume(amount, { allOrNothing: true });
```

Gate visual feedback on the **return value** of `addAtCell`, not on having produced. A machine wired to nothing then stays visibly quiet, which tells the player something true.

## React to individual particles

→ [`mods/steam-turbine-mk2/worker.js`](../mods/steam-turbine-mk2/worker.js) — the only mod here with a worker entry.

This has to live in a worker: the main thread never sees a particle move. Declare `workerEntry` in the manifest.

```js
api.events.on("element:moved", (payload) => { … }, { guard: { elementType: steam } });
```

**The guard is mandatory** for `element:moved` and `terrain:update` — the subscription throws without one, and it must carry exactly one of `elementType` or `terrainType`. The simulation only emits these when a handler for that type exists, so the guard is a switch as much as a filter.

## Talk between main and worker

→ [`mods/steam-turbine-mk2/`](../mods/steam-turbine-mk2) — both halves.

Worker → main is an ordinary event, and custom payloads pass through untouched:

```js
api.main.emitEvent("my.mod:thing", payload);   // worker
api.events.on("my.mod:thing", handler);        // main
```

Main → worker has **no messaging at all**. One channel exists: a shared buffer, created by the main entry at top level and required by the worker.

```js
const flag = api.shared.buffers.create("enabled", { type: "uint8", length: 1 });  // main
const flag = api.shared.buffers.require("enabled", { type: "uint8", length: 1 }); // worker
```

Keys are namespaced per mod on both sides, and main entries always load first. That byte is how a worker learns whether your mod is switched on.

## Paint or read cells in bulk

→ [`mods/creative-mode/main.js`](../mods/creative-mode/main.js)

```js
api.grid.forEachCellInCircle(x, y, radius, (cx, cy) => { … });
api.elements.createAtCellWhenIdle(x, y, elementType);
```

The `WhenIdle` suffix is not decoration: those calls queue until the simulation is between steps. Use them from the main thread.

## Add a research node

→ [`mods/steam-turbine-mk2/main.js`](../mods/steam-turbine-mk2/main.js)

```js
api.tech.registerNode(techId, definition, { parentId: sandkit.enums.Tech.SteamTurbine });
```

It auto-places in the first free slot under the parent and **throws** on a duplicate id, a missing parent, or a full row. Guard it separately: a failed tech node leaves a working structure that has no way to be unlocked, so it must be loud.

---

## Things the API will not do

Confirmed against the shipped code, not guessed from silence:

- **Open a panel on a machine already standing.** The vanilla Filter and Sound Box panels are opened by hardcoded structure-id checks, and no event reports that the player interacted with a structure. Placement-time config exists — `api.structures.registerPlacementConfig`, values land in `structure.data` — but nothing after that.
- **Touch the filesystem or network.** Nothing in the surface reaches Node.
- **Run before the game boots.** Entries run during world initialisation, once per process — which also means a mod that skipped work because a setting was off stays skipped until the game restarts. Gate behaviour, never registration.
- **Undo a registration.** Energy types, structures, processors and event subscriptions are permanent for the session.

The [surface map](https://sandustry-mods.github.io/sandkit-surface-map/) has the full list, and the method-level reference behind it.
