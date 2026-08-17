# Map Studio — the browser editor

**[Open it →](https://sandustry-mods.github.io/mods/map-studio/)**

Generate a Sandustry world from a seed, paint on it, and take it into the game.
No build step and no server: it is one HTML file plus `generator.js`, so opening
`index.html` from disk works as well as the hosted copy.

## Two ways into the game

**A share code**, for a world you only generated. The code carries the seed and
the sliders — paste it into the in-game Map Studio panel (Alt+K in the main
menu) and it rebuilds the identical world there. It does **not** carry painting.

**A `.custommap` file**, for anything you painted. Download it and drop it in the
`custom_maps` folder of your Sandustry user data:

```
macOS    ~/Library/Application Support/sandustry/custom_maps/
Windows  %AppData%\sandustry\custom_maps\
```

Then open the in-game panel with **Alt+K in the main menu**: the map shows up
under *Your maps* with a **play** button next to it. That list reads the folder
directly, so it finds maps the mod never made.

**Do not rename the file.** The game lists maps by reading each file's metadata,
but *opens* one by looking for `<id>.custommap`, so a renamed file is listed and
then refuses to load. The download is already named correctly.

The game also has its own custom-maps browser, and the mod tries to unhide it,
but that depends on reaching a live config object and does not always work. The
Alt+K panel is the path that always does.

The file is exactly what the game writes itself: a metadata line, a newline, and
a record holding six PNG layers as data URLs. The editor can open one again, so a
map can be edited, exported, edited further.

## Why the generator is a separate file

`generator.js` is the single implementation of the world generator. The page
loads it directly; the in-game mod carries a verbatim copy, spliced in by
`node scripts/sync-map-generator.js`, because a mod entry is compiled with
`new Function` and cannot import anything.

`npm run test:map-studio` renders worlds with both copies and compares them byte
for byte. That test is the reason share codes can be trusted: the code is only a
seed and nine numbers, so two generators that disagreed by one constant would
quietly open a different world on each side, and nothing would look broken.

## Terrain colours are not a style choice

The game parses the terrain PNG against a fixed table:

| colour | meaning |
| --- | --- |
| `255,255,255` | Empty — and it records that column's surface height |
| `170,170,170` | Stone |
| `0,0,255` | Water, the real element: it flows |
| `102,204,255` | Ice |
| `255,0,0` | a fixture marker (stored, the cell is left empty) |
| alpha `0` | Fog |
| others | a lookup where one colour can carry a background/foreground pair — `102,102,102` is an open cave with a stone wall behind it |

A colour outside that table is **dropped silently** and becomes a hole in the
world, which is why the palette in the editor is closed and the checks panel
counts stray pixels.

## The checks panel

Three things make a world unplayable in ways that are invisible while you build
it, so they are checked continuously:

- the game drops the player at cell **y = 200** without consulting the map, so
  that cell has to be open sky
- there has to be ground somewhere below it
- at least one fixture marker has to exist

## Known limits

Generated worlds carry **no story prefabs** — no ruins, no boiler, no rocket — so
treat them as sandbox and factory worlds; story progression is not expected to
work. The decorative layers the game's own generator fills in (background walls,
foliage, wall cracks) are left empty.
