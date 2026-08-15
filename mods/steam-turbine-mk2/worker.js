// Steam Turbine Mk2 - simulation-worker half.
//
// Same wrapper as the main entry: a plain script inside an async IIFE, with
// `sandkit` already in scope. This is the worker-side API, so only what is
// listed under SandkitWorkerApi exists here - no settings, no UI, no timers.
//
// This has to live in the worker because that is where elements move. The main
// thread never sees an individual steam particle enter a turbine cell.

const api = sandkit.api;
const MOD_ID = "uolkx.steam-turbine-mk2";

// Must match main.js.
const STRUCTURE = "uolkxSteamTurbineMk2";
const EVENT_GENERATED = "uolkx.steamTurbineMk2:generated";
const ENABLED_BUFFER = "enabled";

// Steam's energy charge lives in data field 1. It is set to 10 when steam is
// created and reset to 0 by whichever turbine gets to it first - that is what
// "Steam depleted of usable energy" means in the tooltip.
const ENERGY_FIELD = 1;

// The turbine is 4x4 cells, and energy is credited to its top-left cell, so
// every cell of the machine has to round down to the same coordinate.
const STRUCTURE_SIZE = 4;

// Created by main.js before worker entries load. `require` throws if it is
// missing, which would take this whole entry down, so it gets its own guard: a
// turbine that cannot see the flag is better off running than not existing.
let enabledFlag = null;
try {
	enabledFlag = api.shared.buffers.require(ENABLED_BUFFER, { type: "uint8", length: 1 });
} catch (e) {
	console.error(`[${MOD_ID}] worker could not read the shared enabled flag, assuming enabled:`, e);
}

const steam = api.elements.getTypeFromId("steam");

// The guard is not optional. `element:moved` is only emitted at all when some
// handler is registered for that element type - the simulation checks
// `hasElementHandlers` before it even builds the payload - and registering
// without a guard throws. So this both filters and switches the event on.
try {
	api.events.on(
		"element:moved",
		(payload) => {
			if (enabledFlag && enabledFlag[0] === 0) return;

			const destination = payload && payload.destination;
			if (!destination) return;

			const { x, y } = destination;
			if (!api.structures.isTypeAtCell(x, y, STRUCTURE)) return;

			// Respects the same per-structure on/off switch the vanilla turbine
			// does, so a disabled Mk2 lets steam through with its charge intact.
			if (!api.structures.processing.isEnabledAt(x, y)) return;

			const energy = api.elements.getDataFieldAtCell(x, y, ENERGY_FIELD);
			if (energy === null || energy < 1) return;

			// Spend the charge first. The multiplier is applied on the main thread,
			// so what crosses here is the raw vanilla amount - which keeps the two
			// halves honest: the worker decides how much steam was consumed, the
			// main thread decides what it is worth.
			api.elements.setDataFieldAtCell(x, y, ENERGY_FIELD, 0);

			api.main.emitEvent(EVENT_GENERATED, {
				turbineX: STRUCTURE_SIZE * Math.floor(x / STRUCTURE_SIZE),
				turbineY: STRUCTURE_SIZE * Math.floor(y / STRUCTURE_SIZE),
				energyAmount: energy,
			});
		},
		{ guard: { elementType: steam } }
	);
} catch (e) {
	console.error(`[${MOD_ID}] worker could not subscribe to element:moved, turbines will produce nothing:`, e);
}
