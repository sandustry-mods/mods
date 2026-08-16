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
// to boot it.
//
// The one thing a mod CANNOT do here: influence the vanilla generator's own
// parameters. Mod entries execute after terrain generation, so by the time this
// file runs the current world is already made. That is exactly why the mod
// generates its own map instead of configuring theirs.
//
// The generator below is a VERBATIM copy of docs/map-studio/generator.js, which
// the browser editor at https://sandustry-mods.github.io/mods/map-studio/ loads
// directly. An entry cannot import a file, so the copy is spliced in by
// `node scripts/sync-map-generator.js` and `npm run test:map-studio` fails if
// the two ever differ. They have to agree exactly: a share code carries only a
// seed and a few numbers, so two generators that disagree would open different
// worlds from the same code.

// --- generator.js begin (verbatim; do not edit here, edit docs/map-studio/generator.js) ---
/*
 * Sandustry Map Studio — world generator.
 *
 * The one implementation. The browser editor loads this file; the in-game mod
 * carries the same maths inline (an entry cannot import), and
 * `npm run test:map-studio` renders maps with both and compares them byte for
 * byte, so the two cannot drift apart without a test going red. That matters
 * because a share code is only a seed and a handful of numbers: if the two
 * generators disagree, the same code opens a different world on each side.
 *
 * Everything here is pure and synchronous. Rendering is banded
 * (`prepare` then `renderBand`) so a caller can spread the work across frames
 * without changing a single pixel of the result.
 *
 * TERRAIN COLOURS ARE NOT A STYLE CHOICE. The game parses the terrain PNG
 * against a fixed table read out of its own loader:
 *   - white         Empty, and records that column's surface height
 *   - 170,170,170   Stone
 *   - 0,0,255       Water (the real element - it flows)
 *   - 102,204,255   Ice
 *   - 255,0,0       a fixture marker (stored, cell left Empty)
 *   - alpha 0       Fog
 *   - the rest come from a lookup where one colour can carry a
 *     background/foreground pair, e.g. 102,102,102 is an open cave with a
 *     stone wall behind it.
 * A colour outside that table is dropped silently and becomes a hole in the
 * world, so PALETTE is closed. Add to it only from the game's own table.
 */
(function (root) {
	"use strict";

	// --- palette -------------------------------------------------------------

	var PALETTE = {
		sky: [255, 255, 255],
		dirt: [0, 0, 0],
		grass: [0, 255, 0],
		moss: [0, 224, 0],
		stone: [170, 170, 170],
		caveInStone: [102, 102, 102],
		caveInDirt: [153, 51, 0],
		water: [0, 0, 255],
		deepWater: [153, 102, 255],
		lava: [255, 102, 0],
		ice: [102, 204, 255],
		frozenSoil: [204, 255, 255],
		fluxite: [175, 0, 224],
		sandium: [255, 85, 0],
		crackstone: [205, 139, 139],
		spore: [255, 255, 0],
		sandstone: [240, 220, 120],
		divider: [0, 102, 0],
		fixture: [255, 0, 0],
	};

	// What each colour is, for the editor's palette. Order is display order.
	var PALETTE_INFO = [
		{ key: "sky", label: "Sky", hint: "Open air. Also sets the surface height of its column." },
		{ key: "grass", label: "Grass", hint: "Dirt with a grass top." },
		{ key: "moss", label: "Moss", hint: "Dirt with moss - the damp variant." },
		{ key: "dirt", label: "Dirt", hint: "Plain soil. Diggable." },
		{ key: "stone", label: "Stone", hint: "The bulk of the underground." },
		{ key: "caveInStone", label: "Cave", hint: "Open space with a stone wall behind it." },
		{ key: "caveInDirt", label: "Cave (dark)", hint: "Open space with no backdrop." },
		{ key: "water", label: "Water", hint: "The real element: it flows and drains." },
		{ key: "deepWater", label: "Still water", hint: "Water against a dirt backdrop." },
		{ key: "lava", label: "Lava", hint: "Lava against a dirt backdrop." },
		{ key: "ice", label: "Ice", hint: "Solid ice." },
		{ key: "frozenSoil", label: "Frozen soil", hint: "The freezing-ice ground of a cold biome." },
		{ key: "sandium", label: "Sandium", hint: "The common ore." },
		{ key: "fluxite", label: "Fluxite", hint: "The deep, valuable one." },
		{ key: "crackstone", label: "Crackstone", hint: "Brittle rock." },
		{ key: "spore", label: "Spore soil", hint: "Grows spores." },
		{ key: "sandstone", label: "Sandstone", hint: "Desert rock." },
		{ key: "divider", label: "Divider", hint: "Stone with a hard divider face." },
		{ key: "fixture", label: "Fixture", hint: "A world marker. Keep at least one, near the surface." },
	];

	// Display tones for the editor canvas, so the map reads like a world rather
	// than a technical drawing. Never written into the exported PNG.
	var SKIN = {
		sky: [22, 30, 44],
		dirt: [58, 44, 33],
		grass: [86, 168, 84],
		moss: [70, 140, 72],
		stone: [112, 116, 124],
		caveInStone: [26, 30, 38],
		caveInDirt: [18, 16, 16],
		water: [46, 110, 214],
		deepWater: [52, 86, 150],
		lava: [214, 92, 36],
		ice: [150, 200, 228],
		frozenSoil: [188, 222, 232],
		fluxite: [168, 72, 206],
		sandium: [206, 108, 44],
		crackstone: [150, 112, 110],
		spore: [168, 158, 70],
		sandstone: [196, 180, 120],
		divider: [40, 92, 48],
		fixture: [255, 64, 64],
	};

	// --- constants the game imposes -----------------------------------------

	// The new-world code drops the player at this cell without consulting the
	// map, so any generated surface has to sit below it or the player starts
	// inside rock.
	var SPAWN_CELL_Y = 200;
	// Half-width of the flattened, cave-free landing area at the map centre.
	var SPAWN_CLEAR = 30;
	// Sizes the game is happy with; 3840 is what vanilla generates.
	var SIZES = [1024, 2048, 3840];

	// --- deterministic noise -------------------------------------------------

	// The same seed must produce the same world on every machine, forever -
	// that is the entire point of sharing one. Nothing here touches
	// Math.random.

	function hashSeed(text) {
		var hash = 2166136261 >>> 0;
		var source = String(text);
		for (var i = 0; i < source.length; i++) {
			hash ^= source.charCodeAt(i);
			hash = Math.imul(hash, 16777619) >>> 0;
		}
		return hash >>> 0;
	}

	// One value in [0,1) for an integer lattice point. The channel keeps
	// features - surface, caves, ore - from correlating with each other.
	function latticeValue(seed, channel, ix, iy) {
		var n = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(channel, 2246822519) + seed) | 0;
		n = (n ^ (n >>> 13)) | 0;
		n = Math.imul(n, 1274126177) | 0;
		n = (n ^ (n >>> 16)) >>> 0;
		return n / 4294967296;
	}

	// Smoothstep, so the interpolation leaves no grid-aligned creases.
	function smooth(t) {
		return t * t * (3 - 2 * t);
	}

	function valueNoise2(seed, channel, x, y) {
		var x0 = Math.floor(x);
		var y0 = Math.floor(y);
		var fx = smooth(x - x0);
		var fy = smooth(y - y0);

		var v00 = latticeValue(seed, channel, x0, y0);
		var v10 = latticeValue(seed, channel, x0 + 1, y0);
		var v01 = latticeValue(seed, channel, x0, y0 + 1);
		var v11 = latticeValue(seed, channel, x0 + 1, y0 + 1);

		var top = v00 + (v10 - v00) * fx;
		var bottom = v01 + (v11 - v01) * fx;
		return top + (bottom - top) * fy;
	}

	// Fractal sum. Four octaves is where extra detail stops being visible at
	// one pixel per cell and only costs time.
	function fbm2(seed, channel, x, y, octaves, frequency) {
		var sum = 0;
		var amplitude = 1;
		var total = 0;
		var f = frequency;
		for (var i = 0; i < octaves; i++) {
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

	// --- parameters ----------------------------------------------------------

	function defaults() {
		return {
			width: 2048,
			height: 2048,
			biome: "temperate",
			relief: 90,
			caves: 0.5,
			caveStyle: 0.5,
			ore: 0.5,
			water: 0.25,
			soil: 0.035,
		};
	}

	var BIOMES = ["temperate", "frozen", "volcanic"];

	// Every value is clamped on the way in, so a hand-edited share code or an
	// old link cannot produce an unopenable world.
	function normalise(params) {
		var p = params || {};
		var base = defaults();
		function number(value, fallback, min, max) {
			var n = typeof value === "number" ? value : parseFloat(value);
			if (!isFinite(n)) n = fallback;
			return Math.min(max, Math.max(min, n));
		}
		var width = number(p.width, base.width, 256, 3840);
		var height = number(p.height, base.height, 512, 3840);
		return {
			// Kept to whole chunks: the simulation works in 64-cell blocks.
			width: Math.round(width / 64) * 64,
			height: Math.round(height / 64) * 64,
			biome: BIOMES.indexOf(p.biome) >= 0 ? p.biome : base.biome,
			relief: Math.round(number(p.relief, base.relief, 20, 200)),
			caves: number(p.caves, base.caves, 0.2, 1),
			caveStyle: number(p.caveStyle, base.caveStyle, 0, 1),
			ore: number(p.ore, base.ore, 0, 1),
			water: number(p.water, base.water, 0, 0.6),
			soil: number(p.soil, base.soil, 0.01, 0.08),
		};
	}

	// --- surface -------------------------------------------------------------

	function surfaceProfile(params, seed) {
		var width = params.width;
		var height = params.height;

		// The baseline moves down to make room for the requested relief, rather
		// than the relief being clipped to fit a fixed baseline. Clipping was the
		// first version and it quietly made the slider do nothing on a small map.
		var base = Math.max(SPAWN_CELL_Y + params.relief + 20, Math.round(height * 0.16));
		var amplitude = params.relief;
		var surface = new Int32Array(width);

		for (var x = 0; x < width; x++) {
			var rolling = fbm1(seed, 11, x, 4, 1 / 260);
			var detail = fbm1(seed, 21, x, 3, 1 / 60) - 0.5;
			var y = base + Math.round((rolling - 0.5) * 2 * amplitude + detail * amplitude * 0.35);
			surface[x] = Math.max(SPAWN_CELL_Y + 12, Math.min(height - 80, y));
		}

		// Flatten the landing area: somewhere to stand, not a cliff edge.
		var centre = Math.floor(width / 2);
		var level = 0;
		var span = SPAWN_CLEAR * 2 + 1;
		for (var i = -SPAWN_CLEAR; i <= SPAWN_CLEAR; i++) {
			level += surface[Math.max(0, Math.min(width - 1, centre + i))];
		}
		level = Math.round(level / span);
		for (var d = -SPAWN_CLEAR - 20; d <= SPAWN_CLEAR + 20; d++) {
			var cx = centre + d;
			if (cx < 0 || cx >= width) continue;
			var blend = Math.min(1, Math.max(0, (Math.abs(d) - SPAWN_CLEAR) / 20));
			surface[cx] = Math.round(level + (surface[cx] - level) * blend);
		}

		return surface;
	}

	// --- terrain -------------------------------------------------------------

	// Everything the band renderer needs, computed once.
	function prepare(params, seedText) {
		var p = normalise(params);
		var seed = hashSeed(seedText);
		var surface = surfaceProfile(p, seed);

		var highest = p.height;
		var deepest = 0;
		for (var x = 0; x < p.width; x++) {
			if (surface[x] < highest) highest = surface[x];
			if (surface[x] > deepest) deepest = surface[x];
		}

		return {
			params: p,
			seed: seed,
			seedText: String(seedText),
			surface: surface,
			// Sea level sits inside the relief: valleys below the line flood and
			// ridges stay dry. Measuring down from the deepest point - the obvious
			// first attempt - puts the line under the whole landscape and makes a
			// world with no water at all.
			seaLevel: Math.round(deepest - (deepest - highest) * p.water),
			stoneDepth: Math.max(6, Math.round(p.height * p.soil)),
			// Both noise fields sit around 0.5, so their combined distance from the
			// middle averages about 0.5 too. Anything near that turns the
			// underground into swiss cheese; the usable band is much lower.
			caveThreshold: 0.06 + p.caves * 0.18,
			// Style runs from tight tunnels to open caverns by scaling the noise.
			caveScale: 1 / (60 + p.caveStyle * 90),
			centre: Math.floor(p.width / 2),
		};
	}

	function write(data, offset, colour) {
		data[offset] = colour[0];
		data[offset + 1] = colour[1];
		data[offset + 2] = colour[2];
		data[offset + 3] = 255;
	}

	// Renders rows [y0, y1) into an RGBA buffer of width*height*4.
	function renderBand(ctx, data, y0, y1) {
		var p = ctx.params;
		var width = p.width;
		var height = p.height;
		var seed = ctx.seed;
		var surface = ctx.surface;
		var seaLevel = ctx.seaLevel;
		var stoneDepth = ctx.stoneDepth;
		var caveScale = ctx.caveScale;
		var caveThreshold = ctx.caveThreshold;
		var centre = ctx.centre;
		var biome = p.biome;

		for (var y = y0; y < y1; y++) {
			for (var x = 0; x < width; x++) {
				var offset = 4 * (x + y * width);
				var top = surface[x];

				if (y < top) {
					// Above ground: sky, unless the column dips below the water line,
					// in which case the gap between the two is a lake.
					write(data, offset, y >= seaLevel ? PALETTE.water : PALETTE.sky);
					continue;
				}

				var depth = y - top;

				// --- caves ---
				// Two fields combined: one alone gives disconnected blobs, while the
				// summed distance-from-middle of two carves connected tunnels with
				// the occasional hall where both agree.
				var open = false;
				if (depth > 6 && y < height - 120) {
					var a = fbm2(seed, 31, x * caveScale, y * caveScale, 4, 1);
					var b = fbm2(seed, 47, x * caveScale * 1.7, y * caveScale * 1.7, 3, 1);
					open = Math.abs(a - 0.5) + Math.abs(b - 0.5) < caveThreshold;
					// The landing site stays solid: the first thing a player sees
					// should be ground, not the roof of a shaft.
					if (open && Math.abs(x - centre) < SPAWN_CLEAR && depth < 60) open = false;
				}

				if (open) {
					// Most caves stay dry. Flooding them all was the first attempt and
					// it turned the underground into an aquifer with walkways.
					var filled = null;
					if (y > seaLevel + 60 && depth > 60) {
						var wet = fbm2(seed, 53, x / 170, y / 170, 2, 1);
						if (biome === "volcanic" && y > height * 0.62 && wet > 0.7) filled = PALETTE.lava;
						else if (wet > 0.72) filled = PALETTE.deepWater;
					}
					write(data, offset, filled || (depth > stoneDepth ? PALETTE.caveInStone : PALETTE.caveInDirt));
					continue;
				}

				// --- solid ground ---
				var colour;
				if (depth === 0) {
					if (biome === "frozen") colour = PALETTE.frozenSoil;
					else if (biome === "volcanic") colour = PALETTE.sandstone;
					else colour = y > seaLevel ? PALETTE.moss : PALETTE.grass;
				} else if (depth < stoneDepth) {
					colour = biome === "frozen" && depth < 6 ? PALETTE.ice : PALETTE.dirt;
				} else {
					colour = PALETTE.stone;
				}

				// --- ore ---
				// Two independent fields, each with its own cutoff. Deriving fluxite
				// from the sandium field by raising the threshold draws every fluxite
				// core inside a sandium ring, which reads as a pattern rather than as
				// geology. The cutoffs are high because averaged octaves cluster
				// tightly around the middle: 0.68 already covers four per cent of the
				// map, which is a carpet, not a vein.
				if (depth > stoneDepth * 0.6) {
					var sandiumVein = fbm2(seed, 61, x / 30, y / 30, 3, 1);
					var fluxiteVein = fbm2(seed, 67, x / 24, y / 24, 3, 1);
					if (y / height > 0.45 && fluxiteVein > 0.855 - p.ore * 0.04) colour = PALETTE.fluxite;
					else if (sandiumVein > 0.795 - p.ore * 0.05) colour = PALETTE.sandium;
					else if (depth > stoneDepth * 2 && fbm2(seed, 73, x / 55, y / 55, 2, 1) < 0.17) colour = PALETTE.crackstone;
				}

				// A little spore soil near the surface so the first minutes are not
				// bare; skipped in a frozen world where it would look wrong.
				if (biome !== "frozen" && depth > 2 && depth < stoneDepth) {
					if (fbm2(seed, 71, x / 70, y / 70, 2, 1) > 0.79) colour = PALETTE.spore;
				}

				write(data, offset, colour);
			}
		}
	}

	// The parser collects red pixels as world fixtures. A map with none leaves
	// that list empty, and anything assuming a fixture exists would throw.
	function stampFixture(ctx, data) {
		var x = ctx.centre;
		var y = ctx.surface[x] - 1;
		if (y < 0) y = 0;
		write(data, 4 * (x + y * ctx.params.width), PALETTE.fixture);
	}

	// Convenience for tests and for callers that do not care about banding.
	function generate(params, seedText, onProgress) {
		var ctx = prepare(params, seedText);
		var width = ctx.params.width;
		var height = ctx.params.height;
		var data = new Uint8ClampedArray(width * height * 4);
		var band = 64;
		for (var y = 0; y < height; y += band) {
			renderBand(ctx, data, y, Math.min(height, y + band));
			if (onProgress) onProgress(Math.min(1, (y + band) / height));
		}
		stampFixture(ctx, data);
		return { data: data, width: width, height: height, ctx: ctx };
	}

	// --- decoration layers ---------------------------------------------------

	// Returned as plain lists so the caller decides how to draw them: the editor
	// paints them as markers, the exporter as single pixels.
	function lights(ctx) {
		var p = ctx.params;
		var out = [];
		var count = Math.round((p.width * p.height) / 90000);
		for (var i = 0; i < count; i++) {
			var x = Math.min(p.width - 1, Math.floor(latticeValue(ctx.seed, 101, i, 0) * p.width));
			// Depth is measured from this column's own surface; reading a fixed
			// column puts lights above ground wherever the terrain rises.
			var top = ctx.surface[x];
			var y = Math.floor(top + 40 + latticeValue(ctx.seed, 103, i, 1) * (p.height - top - 160));
			if (y >= p.height) continue;
			// Warm underground glow. The meta layer encodes brightness as red/100
			// and size as green x 4, which is what the game's light parser reads.
			out.push({ x: x, y: y, r: 255, g: 210, b: 150, brightness: 90, size: 45 });
		}
		return out;
	}

	function sensors(ctx) {
		var p = ctx.params;
		var out = [];
		// Artifacts are the research currency, so a world without them is a world
		// with no tech tree.
		var count = Math.max(12, Math.round((p.width * p.height) / 260000));
		for (var i = 0; i < count; i++) {
			var x = Math.min(p.width - 1, Math.floor(latticeValue(ctx.seed, 111, i, 0) * p.width));
			var top = ctx.surface[x];
			var y = Math.floor(top + 60 + latticeValue(ctx.seed, 113, i, 1) * (p.height - top - 200));
			if (y >= p.height) continue;
			out.push({ x: x, y: y, type: latticeValue(ctx.seed, 117, i, 2) > 0.65 ? 2 : 1 });
		}
		return out;
	}

	// --- share codes ---------------------------------------------------------

	// Compact enough to paste into a chat message: a version byte, the numbers
	// in a fixed order, then the seed text. The mod decodes the same string.
	var SHARE_PREFIX = "SMS1:";

	function encodeShare(params, seedText) {
		var p = normalise(params);
		var parts = [
			p.width,
			p.height,
			BIOMES.indexOf(p.biome),
			p.relief,
			Math.round(p.caves * 100),
			Math.round(p.caveStyle * 100),
			Math.round(p.ore * 100),
			Math.round(p.water * 100),
			Math.round(p.soil * 1000),
			String(seedText),
		];
		return SHARE_PREFIX + parts.join("~");
	}

	function decodeShare(code) {
		if (typeof code !== "string") return null;
		var trimmed = code.trim();
		if (trimmed.indexOf(SHARE_PREFIX) !== 0) return null;
		var parts = trimmed.slice(SHARE_PREFIX.length).split("~");
		if (parts.length < 10) return null;
		var seedText = parts.slice(9).join("~");
		var params = normalise({
			width: parseInt(parts[0], 10),
			height: parseInt(parts[1], 10),
			biome: BIOMES[parseInt(parts[2], 10)] || "temperate",
			relief: parseInt(parts[3], 10),
			caves: parseInt(parts[4], 10) / 100,
			caveStyle: parseInt(parts[5], 10) / 100,
			ore: parseInt(parts[6], 10) / 100,
			water: parseInt(parts[7], 10) / 100,
			soil: parseInt(parts[8], 10) / 1000,
		});
		return { params: params, seed: seedText };
	}

	// --- checks --------------------------------------------------------------

	// The same questions the harness asks: is this world actually playable.
	// Runs over the finished buffer, so it catches hand-painting too.
	function inspect(data, width, height) {
		var counts = {};
		var keys = Object.keys(PALETTE);
		var byRgb = {};
		for (var k = 0; k < keys.length; k++) {
			var c = PALETTE[keys[k]];
			byRgb[c[0] + "," + c[1] + "," + c[2]] = keys[k];
			counts[keys[k]] = 0;
		}
		var unknown = 0;
		for (var i = 0; i < data.length; i += 4) {
			var name = byRgb[data[i] + "," + data[i + 1] + "," + data[i + 2]];
			if (name === undefined) unknown++;
			else counts[name]++;
		}

		var centre = Math.floor(width / 2);
		function nameAt(x, y) {
			var o = 4 * (x + y * width);
			return byRgb[data[o] + "," + data[o + 1] + "," + data[o + 2]];
		}

		var spawnClear = nameAt(centre, SPAWN_CELL_Y) === "sky";
		var groundBelow = -1;
		for (var y = SPAWN_CELL_Y; y < height; y++) {
			var n = nameAt(centre, y);
			if (n !== "sky" && n !== "fixture") {
				groundBelow = y;
				break;
			}
		}

		var problems = [];
		if (!spawnClear) problems.push("The player spawns at cell y=" + SPAWN_CELL_Y + " and that cell is not open sky - they would start inside the ground.");
		if (groundBelow < 0) problems.push("There is no ground under the spawn point; the player would fall forever.");
		if (counts.fixture < 1) problems.push("No fixture marker. Paint at least one red pixel near the surface.");
		if (unknown > 0) problems.push(unknown + " pixels use a colour the game does not know - they will become holes.");

		return {
			counts: counts,
			unknown: unknown,
			total: width * height,
			spawnClear: spawnClear,
			groundBelow: groundBelow,
			problems: problems,
		};
	}

	var api = {
		PALETTE: PALETTE,
		PALETTE_INFO: PALETTE_INFO,
		SKIN: SKIN,
		SIZES: SIZES,
		SPAWN_CELL_Y: SPAWN_CELL_Y,
		SPAWN_CLEAR: SPAWN_CLEAR,
		BIOMES: BIOMES,
		hashSeed: hashSeed,
		latticeValue: latticeValue,
		fbm1: fbm1,
		fbm2: fbm2,
		defaults: defaults,
		normalise: normalise,
		surfaceProfile: surfaceProfile,
		prepare: prepare,
		renderBand: renderBand,
		stampFixture: stampFixture,
		generate: generate,
		lights: lights,
		sensors: sensors,
		encodeShare: encodeShare,
		decodeShare: decodeShare,
		inspect: inspect,
	};

	if (typeof module !== "undefined" && module.exports) module.exports = api;
	root.MapStudioGen = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
// --- generator.js end ---

const Gen = MapStudioGen;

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

// =================== DRAWING THE LAYERS ===================

function makeCanvas(width, height) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas;
}

// Yields to the browser so the progress bar actually paints and the menu does
// not look frozen while a big world is drawn.
function breathe() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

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
		// different knobs, but width/height are what the map browser shows.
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
	seed: randomSeed(),
	params: Gen.defaults(),
	busy: false,
	progress: 0,
	stage: "",
	preview: null,
	generated: null,
	report: null,
	message: null,
	saved: [],
	codeInput: "",
};

let repaint = null;

function randomSeed() {
	return Math.random().toString(36).substring(2, 10);
}

function setParam(key, value) {
	state.params = Gen.normalise(Object.assign({}, state.params, { [key]: value }));
	if (repaint) repaint((v) => v + 1);
}

// Maps here are square, and the two dimensions have to move together or
// normalise() would clamp them apart.
function setSize(value) {
	state.params = Gen.normalise(Object.assign({}, state.params, { width: value, height: value }));
	if (repaint) repaint((v) => v + 1);
}

async function refreshSaved() {
	if (!bridge || !bridge.customMaps) return;
	const result = await attempt(() => bridge.customMaps.list());
	state.saved = Array.isArray(result) ? result : [];
	if (repaint) repaint((v) => v + 1);
}

async function generate() {
	if (state.busy) return;
	state.busy = true;
	state.message = null;
	state.generated = null;
	state.preview = null;
	state.report = null;
	state.progress = 0;
	state.stage = "terrain";
	if (repaint) repaint((v) => v + 1);

	const seedText = state.seed.trim() || randomSeed();
	state.seed = seedText;

	try {
		const ctx = Gen.prepare(state.params, seedText);
		const params = ctx.params;
		const terrain = makeCanvas(params.width, params.height);
		const terrainCtx = terrain.getContext("2d", { willReadFrequently: true });
		const image = terrainCtx.createImageData(params.width, params.height);

		// Banded so the menu keeps painting; the band size does not affect the
		// result, only how often the progress bar moves.
		const band = 128;
		for (let y = 0; y < params.height; y += band) {
			Gen.renderBand(ctx, image.data, y, Math.min(params.height, y + band));
			state.progress = Math.min(1, (y + band) / params.height);
			if (repaint) repaint((v) => v + 1);
			await breathe();
		}
		Gen.stampFixture(ctx, image.data);
		terrainCtx.putImageData(image, 0, 0);

		state.stage = "layers";
		state.progress = 0;
		if (repaint) repaint((v) => v + 1);
		await breathe();

		const lights = makeCanvas(params.width, params.height);
		const lightsMeta = makeCanvas(params.width, params.height);
		const sensors = makeCanvas(params.width, params.height);
		const lightsPen = lights.getContext("2d");
		const metaPen = lightsMeta.getContext("2d");
		const sensorPen = sensors.getContext("2d");

		for (const light of Gen.lights(ctx)) {
			lightsPen.fillStyle = `rgba(${light.r}, ${light.g}, ${light.b}, 1)`;
			lightsPen.fillRect(light.x, light.y, 1, 1);
			metaPen.fillStyle = `rgba(${light.brightness}, ${light.size}, 0, 1)`;
			metaPen.fillRect(light.x, light.y, 1, 1);
		}
		for (const sensor of Gen.sensors(ctx)) {
			sensorPen.fillStyle = sensor.type === 2 ? "rgba(255, 255, 0, 1)" : "rgba(255, 0, 0, 1)";
			sensorPen.fillRect(sensor.x, sensor.y, 1, 1);
		}

		// Authorization and wall stay blank: the loader treats both as optional,
		// and inventing content for a layer whose encoding is not verified would
		// be guessing with someone's world.
		const authorization = makeCanvas(params.width, params.height);
		const wall = makeCanvas(params.width, params.height);

		state.stage = "checking";
		if (repaint) repaint((v) => v + 1);
		await breathe();
		state.report = Gen.inspect(image.data, params.width, params.height);

		state.stage = "encoding";
		if (repaint) repaint((v) => v + 1);
		await breathe();

		const preview = makeCanvas(360, Math.round((360 * params.height) / params.width));
		preview.getContext("2d").drawImage(terrain, 0, 0, preview.width, preview.height);
		state.preview = preview.toDataURL("image/png");
		if (repaint) repaint((v) => v + 1);
		await breathe();

		const name = state.name.trim() || `Seed ${seedText}`;
		const payload = buildPayload(name, seedText, params, {
			terrain,
			lights,
			lightsMeta,
			sensors,
			authorization,
			wall,
		});

		state.generated = { payload, params };
		const problems = state.report.problems.length;
		state.message = problems
			? { ok: false, text: `Generated, but ${problems} problem${problems === 1 ? "" : "s"} - see below` }
			: { ok: true, text: `Generated ${params.width}x${params.height} - ready to save` };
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

// A code from the browser editor rebuilds the exact same world here, because
// both sides run the same generator.
function applyShareCode() {
	const decoded = Gen.decodeShare(state.codeInput);
	if (!decoded) {
		state.message = { ok: false, text: "That does not look like a Map Studio code" };
		if (repaint) repaint((v) => v + 1);
		return;
	}
	state.params = decoded.params;
	state.seed = decoded.seed;
	state.codeInput = "";
	state.message = { ok: true, text: "Code loaded - press Generate" };
	if (repaint) repaint((v) => v + 1);
}

async function copyShareCode() {
	const code = Gen.encodeShare(state.params, state.seed);
	await safe(() => api.ui.prompt("Share this world", code, undefined, "Map Studio", true));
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
		width: "min(660px, calc(100vw - 40px))",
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
	column: { display: "flex", flexDirection: "column", gap: "7px", flex: 1, minWidth: 0 },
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

function slider(label, key, min, max, step, format) {
	return h(
		"div",
		null,
		h("div", { style: styles.label }, `${label}  ${format(state.params[key])}`),
		h("input", {
			type: "range",
			min,
			max,
			step,
			value: state.params[key],
			style: { width: "100%" },
			onChange: (event) => setParam(key, Number(event.currentTarget.value)),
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

				h("div", { style: styles.label }, "Size"),
				h(
					"div",
					{ style: styles.row },
					...Gen.SIZES.map((value) =>
						h(
							"button",
							{
								key: value,
								style: styles.chip(state.params.width === value),
								onClick: () => setSize(value),
							},
							`${value}²`,
						),
					),
				),

				h("div", { style: styles.label }, "Biome"),
				h(
					"div",
					{ style: styles.row },
					...Gen.BIOMES.map((value) =>
						h("button", { key: value, style: styles.chip(state.params.biome === value), onClick: () => setParam("biome", value) }, value),
					),
				),

				slider("Relief", "relief", 20, 200, 5, (v) => `${v} cells`),
				slider("Caves", "caves", 0.2, 1, 0.05, (v) => `${Math.round(v * 100)}%`),
				slider("Cave style", "caveStyle", 0, 1, 0.05, (v) => (v < 0.34 ? "tunnels" : v > 0.66 ? "caverns" : "mixed")),
				slider("Ore", "ore", 0, 1, 0.05, (v) => `${Math.round(v * 100)}%`),
				slider("Water", "water", 0, 0.6, 0.05, (v) => `${Math.round(v * 100)}% flooded`),
				slider("Soil depth", "soil", 0.01, 0.08, 0.005, (v) => `${Math.round(v * 100)}%`),
			),

			// ---- right: preview and result ----
			h(
				"div",
				{ style: { ...styles.column, flex: "0 0 270px" } },

				h("div", { style: styles.label }, "Preview"),
				state.preview
					? h("img", { src: state.preview, style: styles.preview, alt: "map preview" })
					: h(
							"div",
							{ style: { ...styles.preview, height: "170px", display: "flex", alignItems: "center", justifyContent: "center", color: COLORS.dim } },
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

				state.report && state.report.problems.length > 0
					? h(
							"div",
							{ style: { color: COLORS.bad, fontSize: "10px" } },
							...state.report.problems.map((problem, index) => h("div", { key: index }, `• ${problem}`)),
						)
					: null,

				state.report && state.report.problems.length === 0
					? h(
							"div",
							{ style: { color: COLORS.dim, fontSize: "10px" } },
							`caves ${(((state.report.counts.caveInStone + state.report.counts.caveInDirt) / state.report.total) * 100).toFixed(1)}% · ` +
								`sandium ${((state.report.counts.sandium / state.report.total) * 100).toFixed(2)}% · ` +
								`fluxite ${((state.report.counts.fluxite / state.report.total) * 100).toFixed(2)}%`,
						)
					: null,

				!bridge
					? h("div", { style: { color: COLORS.bad, fontSize: "10px" } }, "No desktop bridge in this build - maps can be generated but not saved.")
					: null,

				h("div", { style: { ...styles.label, marginTop: "2px" } }, "Share code"),
				h(
					"div",
					{ style: styles.row },
					h("input", {
						style: styles.input,
						placeholder: "paste a code from the web editor",
						value: state.codeInput,
						onChange: (event) => update(() => (state.codeInput = event.currentTarget.value)),
					}),
					h("button", { style: { ...styles.button("plain"), flex: "0 0 auto" }, onClick: applyShareCode }, "load"),
				),
				h("button", { style: styles.button("plain"), onClick: copyShareCode }, "Copy this world's code"),

				h("div", { style: { ...styles.label, marginTop: "2px" } }, `Your maps  ${state.saved.length}`),
				h(
					"div",
					{ style: { maxHeight: "92px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "3px" } },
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
