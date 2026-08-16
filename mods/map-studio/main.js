// Map Studio - generate custom worlds from a seed and play them, without
// leaving the main menu.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.
//
// WHY THIS WORKS AT ALL, given that "generate a world" is nowhere in the mod API:
//
// The game already ships a complete custom-map pipeline and hides the door to
// it. A `.custommap` file in the user data folder is plain JSON holding six PNG
// layers as data URLs; loading one SKIPS procedural generation entirely and
// builds the world straight from those images. The game reads the file through
// `window.electron.customMaps` (reachable from a mod: entries run in the same
// renderer) and starts it by navigating to `?custom_map=<id>`, which is its own
// boot mechanism, the same one behind `new_game` and `seed=`.
//
// So this mod never touches the game's generator. It draws the six layers
// itself, writes the file the game already knows how to read, and asks the game
// to boot it. Everything below is either drawing pixels or that hand-off.
//
// The one thing a mod CANNOT do here: influence the vanilla generator's own
// parameters. Mod entries execute after terrain generation, so by the time this
// file runs the current world is already made. That is exactly why the mod
// generates its own map instead of configuring theirs.

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;
const MOD_ID = "uolkx.map-studio";

// The Electron preload bridge - our only route to the custom_maps folder.
// Outside the Sandkit apiVersion promise, so every call is wrapped and the
// panel degrades to a clear message rather than breaking.
const bridge = safe(() => window.electron) || null;

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

async function attempt(fn) {
	try {
		return await fn();
	} catch (e) {
		return null;
	}
}

function setting(name, fallback) {
	const value = safe(() => api.settings.get(name));
	if (typeof fallback === "boolean") return typeof value === "boolean" ? value : fallback;
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isEnabled() {
	return setting("enabled", true);
}

// Menu-only, like the inspector: making worlds belongs where you pick one.
// Scene: MainMenu=1, Intro=2, Deploy=3, Game=4.
function inGame() {
	const active = safe(() => api.scene.getActive());
	if (active === undefined || active === null) return true;
	const Scene = safe(() => sandkit.enums.Scene) || {};
	const menuScenes = [Scene.MainMenu, Scene.Intro].filter((value) => typeof value === "number");
	if (menuScenes.length > 0) return !menuScenes.includes(active);
	return active !== 1 && active !== 2;
}

// =================== THE GAME'S OWN MAP BROWSER ===================

// The game has a finished custom-maps screen - list, play, delete - behind a
// config flag that ships false. Flipping it live is the same trick debug-toggle
// uses on the debug flags: getAll() may hand back a copy, so the write is read
// back rather than assumed.
const CUSTOM_MAPS_SCREEN = 27; // ComponentId.CustomMapsScreen

function unhideMapBrowser() {
	const config = safe(() => api.gameConfig.getAll());
	if (!config || !config.customMaps) return false;
	const applied = safe(() => {
		config.customMaps.showCustomMaps = true;
		return true;
	});
	if (!applied) return false;
	const check = safe(() => api.gameConfig.getAll());
	return !!(check && check.customMaps && check.customMaps.showCustomMaps === true);
}

function openMapBrowser() {
	if (!unhideMapBrowser()) {
		safe(() => api.ui.toast("Could not unhide the game's map browser in this build"));
		return;
	}
	const windows = safe(() => sandkit.state.session.windows);
	if (!windows || !windows.customMapsScreen) {
		safe(() => api.ui.toast("This build has no custom maps screen"));
		return;
	}
	windows.customMapsScreen.open = true;
	safe(() => api.ui.update(CUSTOM_MAPS_SCREEN));
	state.open = false;
	if (repaint) repaint((v) => v + 1);
}

// =================== NOISE ===================

// Deterministic value noise: the same seed must always produce the same world,
// on any machine, forever - that is the whole point of sharing a seed. So this
// uses integer hashing rather than Math.random anywhere.

function hashSeed(text) {
	let hash = 2166136261 >>> 0;
	const source = String(text);
	for (let i = 0; i < source.length; i++) {
		hash ^= source.charCodeAt(i);
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash >>> 0;
}

// One lattice value in [0,1) for an integer grid point, mixed with the seed and
// a channel number so different features (surface, caves, ore) never correlate.
function latticeValue(seed, channel, ix, iy) {
	let n = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(channel, 2246822519) + seed) | 0;
	n = (n ^ (n >>> 13)) | 0;
	n = Math.imul(n, 1274126177) | 0;
	n = (n ^ (n >>> 16)) >>> 0;
	return n / 4294967296;
}

// Smoothstep keeps the interpolation free of the grid-aligned creases that
// straight bilinear leaves behind.
function smooth(t) {
	return t * t * (3 - 2 * t);
}

function valueNoise2(seed, channel, x, y) {
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const fx = smooth(x - x0);
	const fy = smooth(y - y0);

	const v00 = latticeValue(seed, channel, x0, y0);
	const v10 = latticeValue(seed, channel, x0 + 1, y0);
	const v01 = latticeValue(seed, channel, x0, y0 + 1);
	const v11 = latticeValue(seed, channel, x0 + 1, y0 + 1);

	const top = v00 + (v10 - v00) * fx;
	const bottom = v01 + (v11 - v01) * fx;
	return top + (bottom - top) * fy;
}

// Fractal sum. Four octaves is the point where more detail stops being visible
// at one pixel per cell and only costs time.
function fbm2(seed, channel, x, y, octaves, frequency) {
	let sum = 0;
	let amplitude = 1;
	let total = 0;
	let f = frequency;
	for (let i = 0; i < octaves; i++) {
		sum += valueNoise2(seed, channel + i, x * f, y * f) * amplitude;
		total += amplitude;
		amplitude *= 0.5;
		f *= 2;
	}
	return sum / total;
}

function fbm1(seed, channel, x, octaves, frequency) {
	return fbm2(seed, channel, x, 0.5, octaves, frequency);
}

// =================== TERRAIN PALETTE ===================

// Every colour here was read out of the game's own blueprint parser, not
// guessed. The parser handles a handful of colours in a switch and looks the
// rest up in a table; anything it does not recognise is silently dropped, which
// would produce a world full of holes - so this list stays closed.
//
//   white          Empty, and records the surface height for that column
//   170 grey       Stone
//   0,0,255        actual Water element (flows)
//   102,204,255    Ice
//   255,0,0        a fixture marker (the parser stores it and leaves Empty)
//   alpha 0        Fog
//
// The rest come from the built-in table, where a value can be a single terrain
// or a background/foreground pair - which is how an open cave with a stone wall
// behind it is one colour.
const PALETTE = {
	sky: [255, 255, 255],
	dirt: [0, 0, 0],
	grass: [0, 255, 0], // dirt + grass
	moss: [0, 224, 0], // dirt + moss
	stone: [170, 170, 170],
	caveInStone: [102, 102, 102], // stone backdrop, open space
	caveInDirt: [153, 51, 0], // fog: open, no backdrop
	water: [0, 0, 255],
	deepWater: [153, 102, 255], // dirt backdrop + water
	lava: [255, 102, 0], // dirt backdrop + lava
	ice: [102, 204, 255],
	frozenSoil: [204, 255, 255],
	fluxite: [175, 0, 224],
	sandium: [255, 85, 0],
	crackstone: [205, 139, 139],
	spore: [255, 255, 0],
	sandstone: [240, 220, 120],
	fixture: [255, 0, 0],
};

// =================== WORLD PARAMETERS ===================

// Sizes are multiples of the chunk size so nothing lands on a half chunk.
// Vanilla is 3840x3840; the smaller ones exist because generating and encoding
// six layers of 3840 squared takes real time and memory in a browser canvas.
const SIZES = [
	{ id: "small", label: "1024²", width: 1024, height: 1024, note: "quick test" },
	{ id: "medium", label: "2048²", width: 2048, height: 2048, note: "recommended" },
	{ id: "large", label: "3840²", width: 3840, height: 3840, note: "vanilla size, slow" },
];

const BIOMES = [
	{ id: "temperate", label: "Temperate" },
	{ id: "frozen", label: "Frozen" },
	{ id: "volcanic", label: "Volcanic" },
];

// The player is placed at cell y=200 by the game's new-world code, in world
// coordinates it does not read from the map. So the surface has to sit BELOW
// that line or the player starts inside rock - this is the floor under every
// surface calculation here, and the reason a small map is not simply a scaled
// down large one.
const SPAWN_CELL_Y = 200;
const SURFACE_MIN = SPAWN_CELL_Y + 40;

// Half-width of the clearing kept around the spawn column: no caves directly
// under it, so the first thing a player sees is ground rather than a shaft.
const SPAWN_CLEAR = 30;

function surfaceProfile(params, seed) {
	const { width, height } = params;
	// The baseline moves down to make room for the requested relief instead of
	// the relief being clipped to fit the baseline. Clipping was the first
	// version and it quietly made the slider do nothing on a small map: at
	// 1024 the ceiling worked out to 30 cells no matter where the slider sat.
	const base = Math.max(SPAWN_CELL_Y + params.relief + 20, Math.round(height * 0.16));
	const amplitude = params.relief;
	const surface = new Int32Array(width);

	for (let x = 0; x < width; x++) {
		const rolling = fbm1(seed, 11, x, 4, 1 / 260);
		const detail = fbm1(seed, 21, x, 3, 1 / 60) - 0.5;
		let y = base + Math.round((rolling - 0.5) * 2 * amplitude + detail * amplitude * 0.35);
		surface[x] = Math.max(SPAWN_CELL_Y + 12, Math.min(height - 80, y));
	}

	// Flatten the spawn area: a landing pad, not a cliff edge.
	const centre = Math.floor(width / 2);
	let level = 0;
	for (let x = centre - SPAWN_CLEAR; x <= centre + SPAWN_CLEAR; x++) level += surface[Math.max(0, Math.min(width - 1, x))];
	level = Math.round(level / (SPAWN_CLEAR * 2 + 1));
	for (let d = -SPAWN_CLEAR - 20; d <= SPAWN_CLEAR + 20; d++) {
		const x = centre + d;
		if (x < 0 || x >= width) continue;
		const blend = Math.min(1, Math.max(0, (Math.abs(d) - SPAWN_CLEAR) / 20));
		surface[x] = Math.round(level + (surface[x] - level) * blend);
	}

	return surface;
}

// =================== GENERATION ===================

function put(data, offset, colour) {
	data[offset] = colour[0];
	data[offset + 1] = colour[1];
	data[offset + 2] = colour[2];
	data[offset + 3] = 255;
}

function makeCanvas(width, height) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas;
}

// Yields to the browser so the progress bar actually paints and the menu does
// not look frozen for several seconds.
function breathe() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

async function generateTerrain(params, seed, onProgress) {
	const { width, height, biome } = params;
	const canvas = makeCanvas(width, height);
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	const image = ctx.createImageData(width, height);
	const data = image.data;

	const surface = surfaceProfile(params, seed);
	const centre = Math.floor(width / 2);

	// Depth at which the ground stops being soil and becomes rock.
	const stoneDepth = Math.round(height * 0.035);

	// Sea level sits inside the relief, not below it: water fills the valleys
	// that fall beneath the line and leaves the ridges dry. Measuring from the
	// deepest point downwards - the obvious first attempt - puts the line under
	// the entire landscape and produces a world with no water at all.
	let highest = height;
	let deepest = 0;
	for (let x = 0; x < width; x++) {
		if (surface[x] < highest) highest = surface[x];
		if (surface[x] > deepest) deepest = surface[x];
	}
	const seaLevel = Math.round(deepest - (deepest - highest) * params.water);

	const caveScale = 1 / 90;
	// Both noise fields sit around 0.5, so their combined distance from the
	// middle averages about 0.5 as well. Anything near that average turns the
	// underground into swiss cheese - the usable band is much lower, and this
	// maps the slider onto it.
	const caveThreshold = 0.06 + params.caves * 0.18;

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const offset = 4 * (x + y * width);
			const top = surface[x];

			if (y < top) {
				// Above ground: sky, unless this column dips below the water line,
				// in which case the gap between the two is a lake.
				put(data, offset, y >= seaLevel ? PALETTE.water : PALETTE.sky);
				continue;
			}

			const depth = y - top;

			// --- caves ---
			// Two noise fields combined: a single field gives disconnected blobs,
			// while the summed distance-from-middle of two carves connected
			// tunnels with the occasional hall where both fields agree.
			let open = false;
			if (depth > 6 && y < height - 120) {
				const a = fbm2(seed, 31, x * caveScale, y * caveScale, 4, 1);
				const b = fbm2(seed, 47, x * caveScale * 1.7, y * caveScale * 1.7, 3, 1);
				open = Math.abs(a - 0.5) + Math.abs(b - 0.5) < caveThreshold;

				// Keep the landing site solid: the first thing a player sees
				// should be ground, not the roof of a shaft.
				if (open && Math.abs(x - centre) < SPAWN_CLEAR && depth < 60) open = false;
			}

			if (open) {
				// Most caves stay dry: flooding them all was the first attempt and
				// it turned the underground into an aquifer with walkways.
				let filled = null;
				if (y > seaLevel + 60 && depth > 60) {
					const wet = fbm2(seed, 53, x / 170, y / 170, 2, 1);
					if (biome === "volcanic" && y > height * 0.62 && wet > 0.70) filled = PALETTE.lava;
					else if (wet > 0.72) filled = PALETTE.deepWater;
				}
				put(data, offset, filled || (depth > stoneDepth ? PALETTE.caveInStone : PALETTE.caveInDirt));
				continue;
			}

			// --- solid ground ---
			let colour;
			if (depth === 0) {
				if (biome === "frozen") colour = PALETTE.frozenSoil;
				else if (biome === "volcanic") colour = PALETTE.sandstone;
				else colour = y > seaLevel ? PALETTE.moss : PALETTE.grass;
			} else if (depth < stoneDepth) {
				colour = biome === "frozen" && depth < 6 ? PALETTE.ice : PALETTE.dirt;
			} else {
				colour = PALETTE.stone;
			}

			// --- ore veins ---
			// Two independent fields, each with its own cutoff. Deriving fluxite
			// from the sandium field by raising the threshold - the first attempt -
			// draws every fluxite core inside a sandium ring, which reads as a
			// pattern rather than as geology. Richness moves the cutoffs, so a
			// rich world has more veins rather than fatter ones.
			//
			// The cutoffs are high because averaged octaves cluster tightly around
			// the middle: 0.68 covers four per cent of the map, which is a carpet,
			// not a vein.
			if (depth > stoneDepth * 0.6) {
				const sandiumVein = fbm2(seed, 61, x / 30, y / 30, 3, 1);
				const fluxiteVein = fbm2(seed, 67, x / 24, y / 24, 3, 1);

				// Fluxite is the deep prize; sandium is the one you trip over.
				if (y / height > 0.45 && fluxiteVein > 0.855 - params.ore * 0.04) colour = PALETTE.fluxite;
				else if (sandiumVein > 0.795 - params.ore * 0.05) colour = PALETTE.sandium;
				else if (depth > stoneDepth * 2 && fbm2(seed, 73, x / 55, y / 55, 2, 1) < 0.17) colour = PALETTE.crackstone;
			}

			// A little spore soil near the surface makes the first minutes less
			// bare; skipped in a frozen world where it would look wrong.
			if (biome !== "frozen" && depth > 2 && depth < stoneDepth) {
				const patch = fbm2(seed, 71, x / 70, y / 70, 2, 1);
				if (patch > 0.79) colour = PALETTE.spore;
			}

			put(data, offset, colour);
		}

		if ((y & 63) === 0) {
			onProgress(y / height);
			await breathe();
		}
	}

	// --- the fixture marker ---
	// The parser collects red pixels as world fixtures. The game only reads
	// fixtures[0] for the menu scene, but a map without one leaves that array
	// empty, and anything that assumes a fixture exists would then throw.
	const fixtureY = surface[centre] - 1;
	put(data, 4 * (centre + fixtureY * width), PALETTE.fixture);

	ctx.putImageData(image, 0, 0);
	onProgress(1);
	return { canvas, surface, seaLevel };
}

// The remaining five layers are almost entirely empty, so they are drawn with a
// handful of fillRect calls on a transparent canvas instead of allocating five
// more full-size pixel buffers - which at 3840² is the difference between 90 MB
// and nothing.
function generateLights(params, seed, surface) {
	const { width, height } = params;
	const lights = makeCanvas(width, height);
	const meta = makeCanvas(width, height);
	const lightsCtx = lights.getContext("2d");
	const metaCtx = meta.getContext("2d");

	// Scattered cave lighting, in the same spirit as the game's own cave region
	// lights: without any, the underground is pitch black.
	const count = Math.round((width * height) / 90000);
	for (let i = 0; i < count; i++) {
		const x = Math.min(width - 1, Math.floor(latticeValue(seed, 101, i, 0) * width));
		// Depth is measured from this column's own surface: reading the leftmost
		// column instead puts lights above ground wherever the terrain rises.
		const top = surface[x];
		const y = Math.floor(top + 40 + latticeValue(seed, 103, i, 1) * (height - top - 160));
		if (y >= height) continue;

		// Warm underground glow; the meta layer carries brightness (red/100) and
		// size (green x 4), which is the encoding the game's light parser uses.
		lightsCtx.fillStyle = "rgba(255, 210, 150, 1)";
		lightsCtx.fillRect(x, y, 1, 1);
		metaCtx.fillStyle = "rgba(90, 45, 0, 1)";
		metaCtx.fillRect(x, y, 1, 1);
	}

	return { lights, meta };
}

function generateSensors(params, seed, surface) {
	const { width, height } = params;
	const canvas = makeCanvas(width, height);
	const ctx = canvas.getContext("2d");

	// Artifacts are the research currency, so a world with none is a world with
	// no tech tree. Red is Artifact1, yellow is Artifact2 - the parser reads
	// exactly those two.
	const count = Math.max(12, Math.round((width * height) / 260000));
	for (let i = 0; i < count; i++) {
		const x = Math.floor(latticeValue(seed, 111, i, 0) * width);
		const column = Math.min(width - 1, Math.max(0, x));
		const y = Math.floor(surface[column] + 60 + latticeValue(seed, 113, i, 1) * (height - surface[column] - 200));
		if (y >= height) continue;
		ctx.fillStyle = latticeValue(seed, 117, i, 2) > 0.65 ? "rgba(255, 255, 0, 1)" : "rgba(255, 0, 0, 1)";
		ctx.fillRect(x, y, 1, 1);
	}

	return canvas;
}

// =================== SAVING AND STARTING ===================

// The game encodes a blueprint as {width, height, dataUrl}; reading one back is
// just an Image load. Matching that shape exactly is what makes the file
// indistinguishable from one the game wrote itself.
function encodeLayer(canvas) {
	return { width: canvas.width, height: canvas.height, dataUrl: canvas.toDataURL("image/png") };
}

function buildPayload(name, seedText, params, layers) {
	const id = `map_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
	return {
		id,
		name,
		seed: seedText,
		createdAt: new Date().toISOString(),
		version: safe(() => api.gameConfig.get("version")) || "0.0.0",
		// The game's own generator records its noise settings here. Ours are
		// different knobs, but width/height are what the map browser shows and
		// what any future re-generation would need.
		params: {
			width: params.width,
			height: params.height,
			scale: params.caves,
			threshold: params.ore,
			cellSize: 1,
		},
		terrain: encodeLayer(layers.terrain),
		lights: encodeLayer(layers.lights),
		lightsMeta: encodeLayer(layers.lightsMeta),
		sensors: encodeLayer(layers.sensors),
		authorization: encodeLayer(layers.authorization),
		wall: encodeLayer(layers.wall),
		prefabPlacements: [],
		foliageClusters: [],
		wallCracks: [],
	};
}

async function saveMap(payload) {
	if (!bridge || !bridge.customMaps) return { ok: false, error: "no desktop bridge" };
	const result = await attempt(() => bridge.customMaps.save(payload.id, payload.name, payload));
	if (result && result.success) return { ok: true, path: result.path };
	return { ok: false, error: (result && result.error) || "the game refused to write the file" };
}

// Starting a map is the game's own boot path: it reads `custom_map` out of the
// query string on load and skips generation entirely.
function playMap(id) {
	const url = safe(() => new URL(window.location.href));
	if (!url) return;
	url.search = `?custom_map=${encodeURIComponent(id)}`;
	safe(() => sandkit.state.session.music.engine.fadeOut(300));
	window.location.href = url.toString();
}

// =================== PANEL STATE ===================

const state = {
	open: false,
	name: "",
	seed: "",
	sizeId: "medium",
	biome: "temperate",
	caves: 0.5,
	ore: 0.5,
	water: 0.25,
	relief: 90,
	busy: false,
	progress: 0,
	stage: "",
	preview: null,
	generated: null, // { payload, params }
	message: null,
	saved: [],
};

let repaint = null;

function randomSeed() {
	return Math.random().toString(36).substring(2, 10);
}

state.seed = randomSeed();

function currentSize() {
	return SIZES.find((size) => size.id === state.sizeId) || SIZES[1];
}

function currentParams() {
	const size = currentSize();
	return {
		width: size.width,
		height: size.height,
		biome: state.biome,
		caves: state.caves,
		ore: state.ore,
		water: state.water,
		relief: state.relief,
	};
}

async function refreshSaved() {
	if (!bridge || !bridge.customMaps) return;
	const result = await attempt(() => bridge.customMaps.list());
	const list = result && (Array.isArray(result) ? result : result.data || result.maps);
	state.saved = Array.isArray(list) ? list : [];
	if (repaint) repaint((v) => v + 1);
}

async function generate() {
	if (state.busy) return;
	state.busy = true;
	state.message = null;
	state.generated = null;
	state.preview = null;
	state.progress = 0;
	state.stage = "terrain";
	if (repaint) repaint((v) => v + 1);

	const params = currentParams();
	const seedText = state.seed.trim() || randomSeed();
	state.seed = seedText;
	const seed = hashSeed(seedText);

	try {
		const { canvas: terrain, surface } = await generateTerrain(params, seed, (progress) => {
			state.progress = progress;
			if (repaint) repaint((v) => v + 1);
		});

		state.stage = "lights";
		if (repaint) repaint((v) => v + 1);
		await breathe();
		const { lights, meta } = generateLights(params, seed, surface);
		const sensors = generateSensors(params, seed, surface);

		// Authorization and wall are left blank on purpose: the parser treats
		// both as optional, and inventing content for layers whose encoding is
		// not verified would be guessing with someone's world.
		const authorization = makeCanvas(params.width, params.height);
		const wall = makeCanvas(params.width, params.height);

		state.stage = "encoding";
		state.progress = 0;
		if (repaint) repaint((v) => v + 1);
		await breathe();

		// A small preview, drawn before the big encode so there is something to
		// look at while the PNGs are being written.
		const preview = makeCanvas(360, Math.round((360 * params.height) / params.width));
		preview.getContext("2d").drawImage(terrain, 0, 0, preview.width, preview.height);
		state.preview = preview.toDataURL("image/png");
		if (repaint) repaint((v) => v + 1);
		await breathe();

		const name = state.name.trim() || `Seed ${seedText}`;
		const payload = buildPayload(name, seedText, params, {
			terrain,
			lights,
			lightsMeta: meta,
			sensors,
			authorization,
			wall,
		});

		state.generated = { payload, params };
		state.message = { ok: true, text: `Generated ${params.width}x${params.height} - ready to save` };
	} catch (error) {
		console.error(`[${MOD_ID}] generation failed:`, error);
		state.message = { ok: false, text: `Generation failed: ${error && error.message ? error.message : error}` };
	}

	state.busy = false;
	state.stage = "";
	if (repaint) repaint((v) => v + 1);
}

async function saveAndMaybePlay(play) {
	if (!state.generated || state.busy) return;
	state.busy = true;
	state.stage = "saving";
	if (repaint) repaint((v) => v + 1);

	const result = await saveMap(state.generated.payload);
	state.busy = false;
	state.stage = "";

	if (!result.ok) {
		state.message = { ok: false, text: `Could not save: ${result.error}` };
		if (repaint) repaint((v) => v + 1);
		return;
	}

	state.message = { ok: true, text: play ? "Saved - starting the world…" : "Saved to your custom maps" };
	if (repaint) repaint((v) => v + 1);
	refreshSaved();

	if (play) playMap(state.generated.payload.id);
}

// =================== UI ===================

const COLORS = {
	bg: "rgba(10,13,18,0.96)",
	border: "rgba(150,170,200,0.3)",
	text: "#dde5ee",
	dim: "#8ba3ba",
	accent: "#8cc4ff",
	good: "#7fe0a0",
	bad: "#ff8f8f",
	warm: "#ffc46b",
};

const styles = {
	root: {
		position: "fixed",
		top: "50%",
		left: "50%",
		transform: "translate(-50%, -50%)",
		zIndex: 2147483646,
		width: "min(640px, calc(100vw - 40px))",
		maxHeight: "calc(100vh - 60px)",
		display: "flex",
		flexDirection: "column",
		background: COLORS.bg,
		border: `1px solid ${COLORS.border}`,
		borderRadius: "6px",
		color: COLORS.text,
		font: "11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace",
		pointerEvents: "auto",
		userSelect: "none",
		boxShadow: "0 12px 44px rgba(0,0,0,0.65)",
	},
	header: {
		display: "flex",
		justifyContent: "space-between",
		alignItems: "center",
		padding: "9px 12px",
		borderBottom: `1px solid ${COLORS.border}`,
		color: COLORS.accent,
		letterSpacing: "0.06em",
	},
	body: { padding: "10px 12px", overflowY: "auto", display: "flex", gap: "12px" },
	column: { display: "flex", flexDirection: "column", gap: "8px", flex: 1, minWidth: 0 },
	label: { color: COLORS.dim, fontSize: "9px", textTransform: "uppercase", letterSpacing: "0.07em" },
	input: {
		width: "100%",
		padding: "4px 6px",
		background: "rgba(0,0,0,0.5)",
		border: `1px solid ${COLORS.border}`,
		borderRadius: "4px",
		color: COLORS.text,
		font: "inherit",
		boxSizing: "border-box",
	},
	row: { display: "flex", gap: "4px", alignItems: "center" },
	chip: (on) => ({
		flex: 1,
		padding: "4px 2px",
		background: on ? "rgba(140,196,255,0.18)" : "rgba(255,255,255,0.05)",
		border: `1px solid ${on ? COLORS.accent : "transparent"}`,
		borderRadius: "4px",
		color: on ? COLORS.accent : COLORS.dim,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
		textAlign: "center",
	}),
	button: (kind) => ({
		flex: 1,
		padding: "6px 10px",
		background: kind === "primary" ? "rgba(127,224,160,0.16)" : "rgba(255,255,255,0.07)",
		border: `1px solid ${kind === "primary" ? COLORS.good : COLORS.border}`,
		borderRadius: "4px",
		color: kind === "primary" ? COLORS.good : COLORS.text,
		cursor: "pointer",
		font: "inherit",
	}),
	preview: {
		width: "100%",
		border: `1px solid ${COLORS.border}`,
		borderRadius: "4px",
		imageRendering: "pixelated",
		display: "block",
	},
	track: { height: "6px", background: "rgba(255,255,255,0.08)", borderRadius: "3px", overflow: "hidden" },
	close: { background: "none", border: "none", color: COLORS.dim, cursor: "pointer", font: "inherit", fontSize: "14px" },
	footer: { display: "flex", gap: "8px", padding: "9px 12px", borderTop: `1px solid ${COLORS.border}` },
};

function slider(label, value, min, max, step, onChange, format) {
	return h(
		"div",
		null,
		h("div", { style: styles.label }, `${label}  ${format ? format(value) : value}`),
		h("input", {
			type: "range",
			min,
			max,
			step,
			value,
			style: { width: "100%" },
			onChange: (event) => onChange(Number(event.currentTarget.value)),
		}),
	);
}

function StudioPanel() {
	const [, bump] = React.useState(0);

	React.useEffect(() => {
		repaint = bump;
		return () => {
			repaint = null;
		};
	}, []);

	React.useEffect(() => {
		if (state.open) refreshSaved();
	}, [state.open]);

	if (!isEnabled() || inGame() || !state.open) return null;

	const update = (fn) => {
		fn();
		bump((v) => v + 1);
	};

	const size = currentSize();

	return h(
		"div",
		{ style: styles.root, onClick: (e) => e.stopPropagation(), onWheel: (e) => e.stopPropagation() },
		h(
			"div",
			{ style: styles.header },
			h("span", null, "MAP STUDIO"),
			h("button", { style: styles.close, onClick: () => update(() => (state.open = false)) }, "×"),
		),
		h(
			"div",
			{ style: styles.body },

			// ---- left: parameters ----
			h(
				"div",
				{ style: styles.column },

				h("div", { style: styles.label }, "World name"),
				h("input", {
					style: styles.input,
					value: state.name,
					placeholder: `Seed ${state.seed}`,
					onChange: (event) => update(() => (state.name = event.currentTarget.value)),
				}),

				h("div", { style: styles.label }, "Seed"),
				h(
					"div",
					{ style: styles.row },
					h("input", {
						style: styles.input,
						value: state.seed,
						onChange: (event) => update(() => (state.seed = event.currentTarget.value)),
					}),
					h("button", { style: { ...styles.button("plain"), flex: "0 0 auto" }, onClick: () => update(() => (state.seed = randomSeed())) }, "⟳"),
				),

				h("div", { style: styles.label }, `Size  ${size.note}`),
				h(
					"div",
					{ style: styles.row },
					...SIZES.map((entry) =>
						h("button", { key: entry.id, style: styles.chip(state.sizeId === entry.id), onClick: () => update(() => (state.sizeId = entry.id)) }, entry.label),
					),
				),

				h("div", { style: styles.label }, "Biome"),
				h(
					"div",
					{ style: styles.row },
					...BIOMES.map((entry) =>
						h("button", { key: entry.id, style: styles.chip(state.biome === entry.id), onClick: () => update(() => (state.biome = entry.id)) }, entry.label),
					),
				),

				slider("Caves", state.caves, 0.2, 1, 0.05, (value) => update(() => (state.caves = value)), (v) => `${Math.round(v * 100)}%`),
				slider("Ore richness", state.ore, 0, 1, 0.05, (value) => update(() => (state.ore = value)), (v) => `${Math.round(v * 100)}%`),
				slider("Water", state.water, 0, 0.6, 0.05, (value) => update(() => (state.water = value)), (v) => `${Math.round(v * 100)}% of the relief flooded`),
				slider("Relief", state.relief, 20, 200, 5, (value) => update(() => (state.relief = value)), (v) => `${v} cells`),
			),

			// ---- right: preview and result ----
			h(
				"div",
				{ style: { ...styles.column, flex: "0 0 260px" } },

				h("div", { style: styles.label }, "Preview"),
				state.preview
					? h("img", { src: state.preview, style: styles.preview, alt: "map preview" })
					: h(
							"div",
							{ style: { ...styles.preview, height: "180px", display: "flex", alignItems: "center", justifyContent: "center", color: COLORS.dim } },
							"no map generated yet",
						),

				state.busy
					? h(
							"div",
							null,
							h("div", { style: styles.label }, `${state.stage}…`),
							h("div", { style: styles.track }, h("div", { style: { width: `${Math.round(state.progress * 100)}%`, height: "100%", background: COLORS.accent } })),
						)
					: null,

				state.message
					? h("div", { style: { color: state.message.ok ? COLORS.good : COLORS.bad, fontSize: "10px" } }, state.message.text)
					: null,

				!bridge
					? h("div", { style: { color: COLORS.bad, fontSize: "10px" } }, "No desktop bridge in this build - maps can be generated but not saved.")
					: null,

				h("div", { style: { ...styles.label, marginTop: "4px" } }, `Your maps  ${state.saved.length}`),
				h(
					"div",
					{ style: { maxHeight: "110px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "3px" } },
					state.saved.length === 0
						? h("div", { style: { color: COLORS.dim, fontSize: "10px" } }, "none saved yet")
						: state.saved.map((entry) =>
								h(
									"div",
									{ key: entry.id, style: { display: "flex", justifyContent: "space-between", gap: "6px", alignItems: "center" } },
									h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "10px" } }, entry.name || entry.id),
									h("button", { style: { ...styles.button("plain"), flex: "0 0 auto", padding: "1px 7px", fontSize: "10px" }, onClick: () => playMap(entry.id) }, "play"),
								),
							),
				),
			),
		),
		h(
			"div",
			{ style: styles.footer },
			h("button", { style: styles.button("plain"), disabled: state.busy, onClick: generate }, state.busy ? "working…" : "Generate"),
			h("button", { style: styles.button("plain"), disabled: !state.generated || state.busy, onClick: () => saveAndMaybePlay(false) }, "Save"),
			h("button", { style: styles.button("primary"), disabled: !state.generated || state.busy, onClick: () => saveAndMaybePlay(true) }, "Save & play"),
			h("button", { style: { ...styles.button("plain"), flex: "0 0 auto" }, onClick: openMapBrowser, title: "The game's own custom map browser" }, "Browser"),
		),
	);
}

// =================== SETUP ===================

// Alt+K rather than Alt+M: the flow meter already listens for Alt+M globally,
// and a hotkey that silently toggles another mod is worse than an odd letter.
window.addEventListener(
	"keydown",
	(event) => {
		if (!isEnabled() || !event.altKey || event.code !== "KeyK") return;
		if (inGame()) return;
		state.open = !state.open;
		if (repaint) repaint((v) => v + 1);
		event.preventDefault();
		event.stopPropagation();
	},
	true,
);

const disposePanel = safe(() => api.ui.inject("map-studio-panel", StudioPanel));
if (!disposePanel) console.warn(`[${MOD_ID}] api.ui.inject failed - panel unavailable`);

// Unhiding the browser at load costs nothing and means the game's own screen is
// there for anyone who never opens this panel.
if (isEnabled() && setting("unhideBrowser", true)) {
	const ok = unhideMapBrowser();
	console.log(`[${MOD_ID}] game map browser ${ok ? "unhidden" : "could not be unhidden"}`);
}

console.log(`[${MOD_ID}] loaded (bridge: ${bridge ? "available" : "unavailable"}) - alt+K in the main menu`);
