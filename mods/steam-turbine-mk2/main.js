// Steam Turbine Mk2 - a second-tier steam turbine that pays out more energy per
// steam particle than the vanilla one.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.
//
// The vanilla turbine is itself written against this same API, so this mod is a
// deliberate mirror of it: register the structure, join the energy grid as a
// conductor, have the simulation worker strip the charge off passing steam, and
// flush what was collected into the grid on a timer. The one thing we add is a
// multiplier applied at flush time.

const api = sandkit.api;
const MOD_ID = "uolkx.steam-turbine-mk2";

const STRUCTURE = "uolkxSteamTurbineMk2";
const SPRITE = "uolkxSteamTurbineMk2";
const TECH = "uolkxSteamTurbineMk2";

// Must match worker.js. The worker announces harvested charge on this event.
const EVENT_GENERATED = "uolkx.steamTurbineMk2:generated";

// Must match worker.js. One byte, 1 = the mod is on. This is the only way the
// worker can see a setting: it cannot read api.settings, and main->worker
// messaging is not part of the mod API, but a shared buffer crosses freely.
const ENABLED_BUFFER = "enabled";

// The vanilla turbine flushes on the same 100ms cadence. Matching it keeps the
// two tiers feeling identical in how promptly power shows up.
const FLUSH_INTERVAL_MS = 100;

// Vanilla steam carries `data: { energy: 10 }`, so this is what one particle is
// worth to an Mk1 turbine. Only used to phrase the console log in familiar units.
const VANILLA_ENERGY_PER_STEAM = 10;

// A cell is 4 px and the turbine is 4x4 cells, so its centre in world
// coordinates is `4 * cell + 8`.
const CELL_SIZE = 4;
const STRUCTURE_CENTRE_OFFSET = 8;

// Cadence of the light pulse that runs along the wires. All four numbers are the
// vanilla turbine's: a new wave may start every 250ms, advances one step every
// 25ms, is drawn on a 16ms tick, and never draws more than a handful of lights
// per tick. Without the throttle a hall of turbines charging a battery every
// 100ms floods the screen and the light pool both.
// Widened from vanilla's 250ms: with several turbines feeding one battery the
// waves overlap into a solid glow rather than reading as a pulse.
const CASCADE_INTERVAL_MS = 450;
const CASCADE_STEP_MS = 25;
const CASCADE_TICK_MS = 16;
const CASCADE_LIGHTS_PER_TICK = 4;
const CASCADE_MAX_POINTS = 256;
const CASCADE_MAX_STEPS = 64;

// How often one turbine may raise its flash. The vanilla turbine has no such
// limit; see sourceEffect for why this one needs it.
const FLASH_INTERVAL_MS = 900;

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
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

function effectsOn() {
	return setting("showEffects", true);
}

function multiplier() {
	// Clamped to the same range the settings UI enforces, in case a hand-edited
	// config gets through. A zero or negative multiplier would silently eat steam.
	const value = setting("energyMultiplier", 3);
	return Math.min(20, Math.max(1, value));
}

// =================== ENABLED FLAG, SHARED WITH THE WORKER ===================

// Created before the worker entry loads - the game loads every main entry first,
// then hands the worker entries to the simulation threads, and worker.js calls
// `require()` on this key, which throws if it is missing. So this has to happen
// at the top level of the entry, not inside a callback.
let enabledFlag = null;
try {
	enabledFlag = api.shared.buffers.create(ENABLED_BUFFER, { type: "uint8", length: 1 });
} catch (e) {
	console.error(`[${MOD_ID}] could not create the shared enabled flag:`, e);
}

function publishEnabled() {
	if (!enabledFlag) return;
	enabledFlag[0] = isEnabled() ? 1 : 0;
}

publishEnabled();
safe(() => api.settings.onChange(publishEnabled));

// =================== STRUCTURE ===================

// The sprite is 16x16 px, which is 4x4 cells - the same footprint as the vanilla
// turbine, and the reason the worker snaps coordinates to a multiple of 4.
try {
	await api.sprites.loadFromMod(SPRITE, "turbine-mk2.png");
} catch (e) {
	// Not fatal on its own: the structure still registers and works, it just
	// draws as nothing. Worth shouting about, because an invisible machine reads
	// as a much stranger bug than a missing texture.
	console.error(`[${MOD_ID}] sprite failed to load, the turbine will be invisible:`, e);
}

// Registered unconditionally, even when the mod is switched off. Skipping this
// would make every already-built Mk2 an unknown structure type in the save, so
// the master switch gates behaviour (below, and in the worker) instead of
// registration. Passing `name`/`description` as plain strings makes the game
// register the `structures|<id>|name` translation keys for us.
try {
	api.structures.register({
		id: STRUCTURE,
		name: "Steam Turbine Mk2",
		description:
			"An uprated steam turbine. Generates several times the energy of a standard turbine from the same steam.\n\nStores no energy itself - connect it to a Power Brick or an Energy Connector network.",
		categoryKey: "energy",
		buildModes: [{ type: "line", directions: ["horizontal"] }],
		variants: [{ id: STRUCTURE, angles: [0, 90, 180, 270] }],
		render: {
			imageName: SPRITE,
			size: { width: 16, height: 16 },
			offset: { x: 0, y: 0 },
			// Reuses the vanilla turbine's ambience group so a hall of Mk2s sounds
			// like a turbine hall rather than silence.
			ambienceGroup: "steamTurbines",
		},
	});
} catch (e) {
	console.error(`[${MOD_ID}] structure registration failed, the mod cannot work:`, e);
}

// Conductor, not storage - the same choice the vanilla turbine makes. A turbine
// produces into the network and holds nothing of its own; registering it as
// storage would give it a phantom capacity that never fills.
// This cannot be undone at runtime, so it is never wrapped in a quiet helper.
try {
	api.energy.registerType(STRUCTURE, "conductor");
} catch (e) {
	console.error(`[${MOD_ID}] energy grid registration failed, the turbine will produce nothing:`, e);
}

// =================== RESEARCH ===================

// registerNode throws if the id is taken or if the grid slot below the parent is
// occupied, and either would abort the rest of this entry, so it gets its own
// guard. A missing tech node is survivable - the structure exists, it just has no
// way to be unlocked - which is exactly why it must be loud.
const techId = safe(() => sandkit.enums.Tech.SteamTurbine);
if (safe(() => api.tech.getDefinitionById(TECH))) {
	// Already registered by an earlier world load in this session. Entries are
	// meant to run once per process, but this is cheap insurance.
} else if (techId === undefined || techId === null) {
	console.error(`[${MOD_ID}] could not find the vanilla Steam Turbine tech, skipping the research node`);
} else {
	safe(() =>
		api.i18n.register("en", {
			[`tech|${TECH}|description`]: "Unlocks the Steam Turbine Mk2, which generates several times the energy of a standard turbine from the same steam.",
		})
	);

	try {
		api.tech.registerNode(
			TECH,
			{
				descriptionKey: `tech|${TECH}|description`,
				cost: Math.max(0, setting("researchCost", 6000)),
				currencyType: "gold",
				isElectricity: true,
				electricityNodeStyle: true,
				branch: "electricity",
				requires: [techId],
				unlocks: { structures: [STRUCTURE] },
			},
			{ parentId: techId }
		);
	} catch (e) {
		console.error(`[${MOD_ID}] research node registration failed, the turbine has no way to unlock:`, e);
	}
}

// =================== ENERGY COLLECTION ===================

// Keyed by turbine cell so several particles arriving in the same 100ms window
// are paid out as one addition instead of a hundred tiny ones.
const pending = new Map();

function key(x, y) {
	return 100000 * x + y;
}

safe(() =>
	api.events.on(EVENT_GENERATED, (payload) => {
		const { turbineX, turbineY, energyAmount } = payload || {};
		if (!Number.isFinite(turbineX) || !Number.isFinite(turbineY)) return;
		if (!Number.isFinite(energyAmount) || energyAmount <= 0) return;

		const id = key(turbineX, turbineY);
		const entry = pending.get(id);
		if (entry) entry.amount += energyAmount;
		else pending.set(id, { x: turbineX, y: turbineY, amount: energyAmount });
	})
);

// =================== GENERATION FEEDBACK ===================

// The vanilla turbine gets its sparks, flash and wire pulse from `energy.addBatch`,
// which takes `onSourceAdded` and `onPathCharged` callbacks. Mods only get
// `addAtCell`, and that one reads `onPathCharged` but never calls `onSourceAdded`
// - so the wire pulse comes from the engine and the effect at the turbine itself
// is raised by hand below. Both are deliberate copies of what Mk1 does, so the
// two tiers look like the same family of machine.

const CASCADE_LIGHT = {
	brightness: 0.5,
	durationMs: 180,
	size: 22,
	color: [1, 1, 1, 1],
	decay: "linear",
	// Lowest priority and droppable: this is decoration, and it must never push a
	// meaningful light out of the pool.
	priority: -1,
	skipDedup: true,
	noopIfFull: true,
};

// Last time each turbine was allowed its flash, keyed by turbine cell.
const lastFlashMs = new Map();

function sourceEffect(cellX, cellY, now) {
	const worldX = CELL_SIZE * cellX + STRUCTURE_CENTRE_OFFSET;
	const worldY = CELL_SIZE * cellY + STRUCTURE_CENTRE_OFFSET;

	// Sparks every flush - they are small, short and read as a running machine.
	safe(() =>
		api.effects.createParticlesAtWorld(worldX, worldY, {
			count: 1,
			minSpeed: 5,
			maxSpeed: 10,
			color: 0xffffff,
			minSize: 0.25,
			maxSize: 0.5,
			minLifetime: 3.3,
			maxLifetime: 6.6,
		})
	);

	// The flash is the expensive one to look at. Vanilla raises it on every source
	// added, which at a 100ms flush and a ~1s decay means a dozen of them stacked
	// on one machine at all times - fine for the occasional turbine, blinding for a
	// wall of them. So it is rate limited per turbine and much shorter lived, and
	// the sound is kept on its own limiter below.
	const previous = lastFlashMs.get(key(cellX, cellY));
	if (previous === undefined || now - previous >= FLASH_INTERVAL_MS) {
		// Bounded so a long session that has built and demolished a lot of turbines
		// cannot grow this without limit.
		if (lastFlashMs.size > 4096) lastFlashMs.clear();
		lastFlashMs.set(key(cellX, cellY), now);
		safe(() =>
			api.effects.createLightAtWorld(worldX, worldY, {
				brightness: 0.55,
				durationMs: 700,
				size: 55,
				color: [1, 1, 1, 1],
				decay: "linear",
				priority: -1,
				noopIfFull: true,
			})
		);
	}

	const options = safe(() => api.sound.calculateDistanceOptionsAtWorld(worldX, worldY, 0.04));
	if (!options || options.distanceToPlayer === undefined || options.distanceToPlayer > 1000) return;
	safe(() =>
		api.sound.play("flamethrower", {
			volume: options.volume,
			pan: options.pan,
			filters: options.filters,
			playbackRate: 0.1 + 0.1 * Math.random(),
			fadeOut: 2,
			// One shared key across every Mk2, so a hundred turbines still sound
			// like one machine hall rather than a hundred overlapping samples.
			rateLimitKey: `${MOD_ID}:generate`,
			rateLimitMs: 1000,
		})
	);
}

// Points of the most recent charge path, keyed by cell so branches that overlap
// light up once, at the earliest step either branch reached them.
const cascadePoints = new Map();
const cascadeBuckets = Array.from({ length: CASCADE_MAX_STEPS }, () => []);
let cascadeActive = false;
let cascadeStartMs = 0;
let nextCascadeMs = 0;
let cascadeLastTickMs = -1;
let cascadeBucket = 0;
let cascadeOffset = 0;
let cascadeMaxStep = -1;

// Called by the engine from inside energy.addAtCell, once per path that actually
// delivered energy into a store. First argument is engine state - not ours to touch.
function onPathCharged(_state, path) {
	const room = CASCADE_MAX_POINTS - cascadePoints.size;
	if (room <= 0 || !path || path.length === 0) return;

	// A long wire run is sampled down rather than truncated, so the pulse always
	// reaches the far end instead of stopping partway.
	const taken = Math.min(path.length, room);
	const lastTaken = taken - 1;
	const lastPath = path.length - 1;
	const lastStep = Math.min(taken, CASCADE_MAX_STEPS) - 1;

	for (let i = 0; i < taken; i++) {
		const point = path[lastTaken === 0 ? lastPath : Math.floor((i * lastPath) / lastTaken)];
		const id = key(point.x, point.y);
		const step = lastTaken === 0 ? 0 : Math.floor((i * lastStep) / lastTaken);
		const existing = cascadePoints.get(id);
		if (existing === undefined) {
			cascadePoints.set(id, {
				wx: CELL_SIZE * (point.x + 2),
				wy: CELL_SIZE * (point.y + 2),
				step,
			});
		} else if (step < existing.step) {
			existing.step = step;
		}
	}
}

function startCascade(now) {
	if (cascadePoints.size === 0) return;

	for (let i = 0; i < cascadeBuckets.length; i++) cascadeBuckets[i].length = 0;
	cascadeMaxStep = -1;
	for (const point of cascadePoints.values()) {
		cascadeBuckets[point.step].push(point);
		if (point.step > cascadeMaxStep) cascadeMaxStep = point.step;
	}
	cascadePoints.clear();
	if (cascadeMaxStep < 0) return;

	cascadeActive = true;
	cascadeStartMs = now;
	cascadeLastTickMs = -1;
	cascadeBucket = 0;
	cascadeOffset = 0;
}

try {
	api.triggers.register(`${MOD_ID}:cascade`, {
		interval: CASCADE_TICK_MS,
		callback: async () => {
			if (!cascadeActive) return;
			const now = safe(() => api.time.getTimeMs(), 0) || 0;
			if (now === cascadeLastTickMs) return;
			cascadeLastTickMs = now;

			const reached = Math.min(cascadeMaxStep, Math.floor((now - cascadeStartMs) / CASCADE_STEP_MS));
			let budget = CASCADE_LIGHTS_PER_TICK;

			while (cascadeBucket <= reached && budget > 0) {
				const bucket = cascadeBuckets[cascadeBucket];
				while (cascadeOffset < bucket.length && budget > 0) {
					const point = bucket[cascadeOffset];
					safe(() => api.effects.createLightAtWorld(point.wx, point.wy, CASCADE_LIGHT));
					cascadeOffset++;
					budget--;
				}
				if (cascadeOffset < bucket.length) break;
				cascadeBucket++;
				cascadeOffset = 0;
			}

			if (cascadeBucket > cascadeMaxStep) cascadeActive = false;
		},
	});
} catch (e) {
	console.error(`[${MOD_ID}] cascade trigger registration failed, wires will not light up:`, e);
}

let loggedTotal = 0;
let loggedParticles = 0;
let lastLogMs = 0;

try {
	api.triggers.register(`${MOD_ID}:flush`, {
		interval: FLUSH_INTERVAL_MS,
		callback: async () => {
			if (pending.size === 0) return;

			// The worker already refuses to touch steam while the mod is off, so
			// this is only reached with charge harvested a moment before the switch
			// flipped. Paying it out is the honest thing to do - the steam is
			// already spent.
			const factor = multiplier();

			// The wire pulse is expensive, so only one flush in every 250ms window
			// asks the engine to trace the path at all. The rest add energy the
			// cheap way, exactly as the vanilla turbine does between waves.
			const now = safe(() => api.time.getTimeMs(), 0) || 0;
			const effects = effectsOn();
			const withPath = effects && !cascadeActive && now >= nextCascadeMs;
			if (withPath) cascadePoints.clear();
			const options = withPath ? { onPathCharged } : undefined;

			for (const entry of pending.values()) {
				const amount = entry.amount * factor;
				// Returns how much the network actually took. A turbine wired to
				// nothing, or to a full battery, gets no effect - which makes the
				// sparks a genuine "this one is producing" signal.
				const accepted = safe(() => api.energy.addAtCell(entry.x, entry.y, amount, options), 0);
				if (effects && accepted > 0) sourceEffect(entry.x, entry.y, now);
				loggedTotal += amount;
				loggedParticles += entry.amount / VANILLA_ENERGY_PER_STEAM;
			}
			pending.clear();

			// Closes the throttle window even when nothing was delivered, so a
			// turbine wired to a full battery does not ask for a path trace on
			// every single flush.
			if (withPath) {
				nextCascadeMs = now + CASCADE_INTERVAL_MS;
				startCascade(now);
			}

			if (!setting("debugLog", false)) return;
			if (now - lastLogMs < 3000) return;
			lastLogMs = now;
			console.log(
				`[${MOD_ID}] x${factor}: ~${Math.round(loggedParticles)} steam -> ${Math.round(loggedTotal)} energy`
			);
			loggedTotal = 0;
			loggedParticles = 0;
		},
	});
} catch (e) {
	console.error(`[${MOD_ID}] flush trigger registration failed, turbines will collect but never pay out:`, e);
}

console.log(`[${MOD_ID}] ready (enabled=${isEnabled()}, multiplier=x${multiplier()})`);
