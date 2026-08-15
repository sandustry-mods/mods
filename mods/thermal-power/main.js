// Electric Thermal Buffers - lets a Thermal Buffer be powered from the grid.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.

const api = sandkit.api;
const MOD_ID = "uolkx.thermal-power";

const STRUCTURE = "thermalRelay";
const MODE_ELECTRIC = "electric";
const MODE_THERMAL = "thermal";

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

function modeOf(structure) {
	return structure?.data?.powerMode === MODE_ELECTRIC ? MODE_ELECTRIC : MODE_THERMAL;
}

// Master switch. The game has no built-in way to disable a mod without
// unsubscribing, so this stands in for one: every behaviour below checks it.
function isEnabled() {
	return setting("enabled", true);
}

// Injected UI lives in the "global" overlay slot, which sits above every screen
// including the main menu - and the component stays mounted after leaving a
// world. Scene: MainMenu=1, Intro=2, Deploy=3, Game=4.
function inGame() {
	const active = safe(() => api.scene.getActive());

	// Hide-list, not show-list. Guessing wrong about "which id means in-game"
	// must not blank the UI everywhere - only a scene we positively recognise as
	// a menu suppresses it.
	if (active === undefined || active === null) return true;

	const Scene = safe(() => sandkit.enums.Scene) || {};
	const menuScenes = [Scene.MainMenu, Scene.Intro].filter((value) => typeof value === "number");
	if (menuScenes.length > 0) return !menuScenes.includes(active);
	return active !== 1 && active !== 2;
}


// =================== GRID MEMBERSHIP ===================

// Registered as a conductor, not storage. Storage nodes are only ever filled by
// energy.add() at the moment a generator produces, so a buffer registered as
// storage would sit empty forever waiting for a push that never comes. As a
// conductor it joins the network for connectivity purposes and pulls what it
// needs itself, the same way other machines do.
// Grid registration is the one thing that cannot be undone at runtime, so when
// the mod starts disabled it is skipped entirely. Re-enabling therefore needs a
// reload, which the setting description says.
if (!isEnabled()) {
	console.log(`[${MOD_ID}] disabled in settings, staying out of the energy grid`);
} else {
	try {
		api.energy.registerType(STRUCTURE, "conductor");
		console.log(`[${MOD_ID}] registered ${STRUCTURE} as an energy conductor`);
	} catch (e) {
		// Loud on purpose: without this the buffer is invisible to the grid and
		// nothing else in the mod can work.
		console.error(`[${MOD_ID}] could not register ${STRUCTURE} on the energy grid:`, e);
		safe(() => api.ui.toast("Electric thermal buffers: grid registration failed, see console"));
	}
}

// =================== CONNECTIVITY ===================

// Buffers are energy nodes themselves now, and they are usually built in rows,
// so "the network has more than one node" is true for a row of buffers wired to
// nothing. Only a node that is not a buffer proves a real connection.
function isConnected(structure) {
	const network = safe(() => api.energy.getNetworkAtCell(structure.x, structure.y), null);
	if (!Array.isArray(network)) return false;
	return network.some((node) => node.type !== STRUCTURE);
}

// =================== HEATING ===================

// Driven by our own interval rather than api.structures.addProcessor: the game
// already registers periodic processing for thermalRelay, and a second
// registration for the same structure throws. forEachOfType is what the
// highlight already relies on, so it is known to work here.
let lastReport = 0;

// Per-buffer power state, keyed by position. Feeds the highlight colours.
const bufferState = new Map();

function key(structure) {
	return `${structure.x},${structure.y}`;
}

function heatTick() {
	if (!isEnabled()) {
		if (bufferState.size > 0) bufferState.clear();
		return;
	}

	const costPerHeat = Math.max(0.01, setting("energyPerHeat", 2));
	const maxHeat = Math.max(0, setting("heatPerSecond", 60));
	const verbose = setting("debugLog", false) && performance.now() - lastReport > 5000;
	if (verbose) lastReport = performance.now();

	let total = 0;
	let electric = 0;
	let wired = 0;
	let heated = 0;

	safe(() =>
		api.structures.forEachOfType(STRUCTURE, (structure) => {
			total++;
			if (modeOf(structure) !== MODE_ELECTRIC) {
				bufferState.delete(key(structure));
				return;
			}
			electric++;

			const connected = isConnected(structure);
			if (!connected) {
				bufferState.set(key(structure), "unwired");
				return;
			}
			wired++;

			if (maxHeat <= 0) return;

			const data = structure.data || {};
			const temperature = typeof data.temperature === "number" ? data.temperature : 0;

			// Stop at the ceiling, and stop drawing power there too - a buffer at
			// target temperature should not keep draining the grid for nothing.
			const room = setting("maxTemperature", 1200) - temperature;
			if (room <= 0) {
				bufferState.set(key(structure), "full");
				return;
			}

			// Only ask for the energy this tick can actually use.
			const heatWanted = Math.min(maxHeat, room);
			const taken = safe(() => api.energy.consume(heatWanted * costPerHeat), 0) || 0;

			if (taken <= 0) {
				bufferState.set(key(structure), "nopower");
				return;
			}

			const heat = taken / costPerHeat;

			safe(() => api.structures.setData(structure, { temperature: temperature + heat }));
			bufferState.set(key(structure), "powered");
			heated++;
		}),
	);

	if (verbose) {
		console.log(`[${MOD_ID}] tick`, { total, electric, wired, heated });
	}
}

setInterval(heatTick, 1000);

// =================== MODE SWITCHING ===================

let busy = false;

async function toggleMode(structure) {
	const electric = modeOf(structure) === MODE_ELECTRIC;

	const message = electric ? "Switch this Thermal Buffer back to heat and cold?" : "Power this Thermal Buffer from electricity?\n\nIt must be wired to your grid with Energy Connectors.";

	const confirmed = await safe(() => api.ui.confirm(message, "Thermal Buffer"), false);
	if (!confirmed) return;

	if (electric) {
		safe(() => api.structures.setData(structure, { powerMode: MODE_THERMAL }));
		safe(() => api.ui.toast("Thermal Buffer: heat and cold"));
		return;
	}

	safe(() => api.structures.setData(structure, { powerMode: MODE_ELECTRIC }));

	if (isConnected(structure)) {
		safe(() => api.ui.toast("Thermal Buffer: electric"));
	} else {
		safe(() => api.ui.toast("Thermal Buffer: electric - not wired to a grid yet"));
	}
}

// There is no "clicked a structure" event in the API, so the click is caught in
// the DOM and matched against the cell under the cursor. Shift keeps it clear of
// normal building and grabbing.
window.addEventListener(
	"mousedown",
	(event) => {
		if (!isEnabled() || !event.shiftKey || event.button !== 0 || busy) return;

		const cell = safe(() => api.input.getMouseCellPosition());
		if (!cell) return;

		const structure = safe(() => api.structures.getAtCell(cell.x, cell.y));
		if (!structure) return;
		if (!safe(() => api.structures.isType(structure, STRUCTURE), false)) return;

		event.preventDefault();
		event.stopPropagation();

		busy = true;
		Promise.resolve(toggleMode(structure)).finally(() => {
			busy = false;
		});
	},
	true,
);

// =================== HIGHLIGHT ===================

const BLOCK = safe(() => api.rendering.getGridMetrics().snapGridCellSize, 4) || 4;

let electricBuffers = [];
let lastScan = 0;

function scanBuffers(now) {
	if (now - lastScan < 500) return;
	lastScan = now;

	const found = [];
	safe(() =>
		api.structures.forEachOfType(STRUCTURE, (structure) => {
			if (modeOf(structure) !== MODE_ELECTRIC) return;
			// State comes from the heating tick so the colour reflects what actually
			// happened, not a second guess at connectivity.
			found.push({ x: structure.x, y: structure.y, state: bufferState.get(key(structure)) || "unwired" });
		}),
	);
	electricBuffers = found;
}

function screenScale() {
	const a = safe(() => api.rendering.getDrawPositionAtCell(0, 0));
	const b = safe(() => api.rendering.getDrawPositionAtCell(1, 0));
	if (!a || !b) return null;
	const scale = b.x - a.x;
	return scale > 0 ? scale : null;
}

api.events.on("frame:render", () => {
	if (!isEnabled() || !inGame() || !setting("highlightElectric", true)) return;

	const now = performance.now();
	scanBuffers(now);
	if (electricBuffers.length === 0) return;

	const scale = screenScale();
	if (!scale) return;
	const size = BLOCK * scale;

	safe(() =>
		api.rendering.withOverlayContext((ctx) => {
			ctx.lineWidth = Math.max(1, scale * 0.3);

			for (const buffer of electricBuffers) {
				const pos = safe(() => api.rendering.getDrawPositionAtCell(buffer.x, buffer.y));
				if (!pos) continue;
				// Blue: drawing power. Green: at target temperature. Amber: wired but
				// the grid has nothing to give. Red: not connected to anything.
				if (buffer.state === "powered") ctx.strokeStyle = "rgba(140, 196, 255, 0.85)";
				else if (buffer.state === "full") ctx.strokeStyle = "rgba(127, 224, 160, 0.85)";
				else if (buffer.state === "nopower") ctx.strokeStyle = "rgba(255, 170, 70, 0.9)";
				else ctx.strokeStyle = "rgba(255, 90, 90, 0.9)";
				ctx.strokeRect(pos.x, pos.y, size, size);
			}
		}),
	);
});

// =================== BACKUP REMINDER ===================

// Shown once per machine rather than on every load. Stored in local storage,
// not in the save, so it does not travel with the world file.
const WARNED_KEY = "uolkx.thermal-power:backup-warned";

async function remindAboutBackup() {
	if (!isEnabled()) return;
	if (!setting("backupReminder", true)) return;
	if (safe(() => api.storage.local.get(WARNED_KEY))) return;

	await safe(() =>
		api.ui.alert(
			[
				"This mod stores a power mode on Thermal Buffers inside your save file.",
				"",
				"It is an alpha. Before playing a world you care about, copy your save folder somewhere safe.",
				"Saves live in the Sandustry user data folder, under /saves.",
				"",
				"This reminder appears once. Toggle it in this mod's settings to see it again.",
			].join("\n"),
			"Electric Thermal Buffers",
		),
	);

	safe(() => api.storage.local.set(WARNED_KEY, "1"));
}

// Re-arm the reminder when the player switches the setting back on.
safe(() =>
	api.settings.onChange(() => {
		if (!setting("backupReminder", true)) return;
		safe(() => api.storage.local.remove(WARNED_KEY));
	}),
);

remindAboutBackup();

console.log(`[${MOD_ID}] loaded`);
safe(() => api.ui.toast("Electric thermal buffers ready - shift+click a buffer"));
