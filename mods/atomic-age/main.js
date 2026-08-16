// Atomic Age - a nuclear production chain: silicon and acid chemistry, a uranium
// fuel cycle, and a reactor that burns pellets into grid power.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.
//
// The design decision that shapes this whole file: **there are no contact
// reactions here**. Sandkit's contact recipes have no probability and no
// conditions - `water + sulfur` would fire on every touching pair of cells, in
// every tick, everywhere on the map. Water is not a rare thing in Sandustry
// (lakes, flooded shafts, rain from clouds, Lumlings), so one spilled load of
// sulphur near a shore would turn into an unstoppable acid front. Instead every
// multi-ingredient reaction happens inside the Chemical Vat, which the player has
// to deliberately feed. The bonus is that a vat can do what a contact recipe
// cannot: real ratios, an energy cost, and a buffer.

const api = sandkit.api;
const MOD_ID = "uolkx.atomic-age";

const VAT = "uolkxChemicalVat";
const CENTRIFUGE = "uolkxCentrifuge";
const REACTOR = "uolkxReactorCore";
const TURBINE = "uolkxTurbineSection";

const TECH_CHEMISTRY = "uolkxChemistry";
const TECH_FUEL = "uolkxNuclearFuel";
const TECH_FISSION = "uolkxFission";

// Machines share one implementation, so ownership checks ask the list rather than
// comparing against a single constant.
function isMachineId(structureId) {
	return MACHINES.some((machine) => machine.id === structureId);
}

// A structure is always 4x4 cells (the game's placement check scans exactly
// cellSize x cellSize), and `shape` decides which of those 16 cells become solid
// block: 1 -> Block, 0 -> Empty. shape[0] is the top row, y grows downwards.
// So this is an open-topped bucket: walls on the left and right, a floor, and a
// 2-wide, 3-tall cavity that elements fall into.
const VAT_SHAPE = [
	[1, 0, 0, 1],
	[1, 0, 0, 1],
	[1, 0, 0, 1],
	[1, 1, 1, 1],
];

// Cavity in cell offsets from the structure origin, matching the zeroes above.
const CAVITY_X = 1;
const CAVITY_Y = 0;
const CAVITY_W = 2;
const CAVITY_H = 3;

// Products are dropped out of the bottom, into the row just below the floor -
// the same way the vanilla Snowmaker outputs downwards.
const OUTPUT_Y = 4;
const OUTPUT_W = 4;

// How much of one ingredient a vat will hold, as a multiple of the largest amount
// any recipe asks for. Two batches' worth is enough to keep a machine fed without
// it hoarding: past that, the vat stops swallowing and the surplus stays lying in
// the cavity where the player can see it and take it back with the grabber.
//
// A flat, generous cap was the first version and it was wrong - tip acid into a
// vat and it would quietly eat 32 of them with no way to get them out again.
const INTAKE_BATCHES = 2;

const PROCESS_INTERVAL_MS = 500;
const TICK_SECONDS = PROCESS_INTERVAL_MS / 1000;

// --- reactor thermal model ---
//
// Heat is an energy buffer measured in the same units as grid energy, so the
// numbers stay readable: a core producing 3000 heat per second can feed turbine
// sections worth 3000 energy per second, and anything they do not take is heat
// the cooling water has to carry away.
//
// Overheating never destroys anything (a deliberate choice): past SAFE the core
// throttles itself, and at CRITICAL it produces nothing at all while still
// burning fuel. Cost of carelessness is wasted fuel and downtime, not an hour of
// rebuilding.
const HEAT_SAFE = 6000;
const HEAT_CRITICAL = 12000;
const HEAT_IDLE_LOSS = 200;      // per second, with no fuel burning

// One steam particle carries 10 energy to a vanilla turbine, so the steam route
// is capacity-limited by design: this many particles per second is all a core
// will vent, which is why turbine sections exist.
const STEAM_PER_SECOND = 20;
const HEAT_PER_STEAM = 10;       // matches the charge vanilla steam carries

// Fuel: one pellet burns for this long at full power, then leaves spent fuel.
const PELLET_SECONDS = 60;

// How far to either side a reactor reaches for cooling water. Three cells is
// enough that a pool next to the machine feeds it without the player having to
// flood the cells underneath, which have to stay dry for waste to drop into.
const WATER_REACH = 3;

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

function debugLog() {
	return setting("debugLog", false);
}

// =================== ELEMENTS ===================

// Element type ids are handed out as `max(existing) + 1` and cannot be pinned, so
// the registration order below is part of the save format: a save records the
// number, not the name. Adding an element in the middle later would silently turn
// every stored yellowcake into something else.
//
// That is why all thirteen are registered here and now, including the fusion ones
// nothing produces yet. They cost nothing while unused, and registering them later
// would break every save made before that update.
//
// NEVER reorder this list. Append only, and only at the very end.
const ELEMENTS = [
	// Densities of smelter products are deliberately BELOW their input's.
	//
	// The Smelter replaces what lies on it in place, so a product heavier than the
	// feedstock parks itself on the machine's face and the next load of feedstock
	// cannot reach it - the machine jams and has to be dug out by hand. The
	// engine's displacement rule only compares densities (`density(falling) >
	// density(resting)`) and ignores matter type, so a lighter product gets pushed
	// up and out of the way by the next piece of feedstock falling on it.
	// Vanilla dodges this by making every smelter output a liquid that flows off.
	//
	// Sand is 150, Cinder is 50, oil is 80.
	{
		id: "silicon",
		name: "Silicon",
		description: "Sand smelted down to the element. Lighter than sand, so it floats clear of the smelter.",
		matter: "Solid",
		density: 130,
		metaColor: 0x9aa3ad,
		colors: [[154, 163, 173, 255], [140, 149, 160, 255], [166, 175, 184, 255], [131, 140, 150, 255]],
	},
	{
		id: "sulfur",
		name: "Sulphur",
		description: "A light yellow powder smelted out of oil or cinder. Rises out of both, and is inert until you put it in a vat with water.",
		matter: "Solid",
		// Lighter than Cinder (50) and than oil (80), so it surfaces out of a pile
		// of either instead of sealing the smelter under a layer of itself.
		density: 45,
		metaColor: 0xe0c33a,
		colors: [[224, 195, 58, 255], [212, 182, 44, 255], [236, 209, 74, 255], [200, 171, 40, 255]],
	},
	{
		id: "acid",
		name: "Acid",
		description: "Made from water and sulphur in a Chemical Vat. Dissolves what a vat tells it to and nothing else.",
		matter: "Liquid",
		// Heavier than water (100), so acid sinks in a flooded vessel instead of
		// floating away on top of it.
		density: 110,
		metaColor: 0x7fd94a,
		colors: [[127, 217, 74, 255], [110, 200, 62, 255]],
	},
	{
		id: "dopedSilicon",
		name: "Doped Silicon",
		description: "Silicon mixed with liquid gold. One acid bath away from being a wafer.",
		matter: "Solid",
		density: 170,
		metaColor: 0xb9a05a,
		colors: [[185, 160, 90, 255], [173, 149, 82, 255], [196, 171, 99, 255], [163, 140, 76, 255]],
	},
	{
		id: "wafer",
		name: "Wafer",
		description: "Etched doped silicon. The control electronics later machines are going to want.",
		matter: "Solid",
		density: 175,
		metaColor: 0x5fb8c9,
		colors: [[95, 184, 201, 255], [84, 170, 187, 255], [107, 197, 213, 255], [76, 158, 174, 255]],
	},
	{
		id: "yellowcake",
		name: "Yellowcake",
		description: "Uranium concentrate leached out of redsand with acid. Needs enriching before it is fuel.",
		matter: "Solid",
		density: 200,
		metaColor: 0xd8b331,
		colors: [[216, 179, 49, 255], [203, 167, 42, 255], [228, 191, 62, 255], [191, 157, 38, 255]],
	},
	{
		id: "enrichedUranium",
		name: "Enriched Uranium",
		description: "The fissile fraction of yellowcake. A Synthesizer presses sixteen of them into fuel pellets.",
		matter: "Solid",
		density: 220,
		metaColor: 0x7ad46b,
		colors: [[122, 212, 107, 255], [108, 196, 94, 255], [136, 224, 120, 255], [98, 182, 86, 255]],
	},
	{
		id: "depletedUranium",
		name: "Depleted Uranium",
		description: "What is left after enrichment. Dense, dull, and nothing consumes it yet - a breeder blanket will.",
		matter: "Solid",
		density: 240,
		metaColor: 0x5a5f52,
		colors: [[90, 95, 82, 255], [82, 87, 75, 255], [98, 103, 90, 255], [75, 80, 69, 255]],
	},
	{
		id: "fuelPellet",
		name: "Fuel Pellet",
		description: "Pressed reactor fuel. A Reactor Core burns it, and what is left comes out as spent fuel.",
		matter: "Solid",
		density: 230,
		metaColor: 0x8fe07f,
		colors: [[143, 224, 127, 255], [128, 208, 113, 255], [158, 238, 142, 255]],
	},
	{
		id: "spentFuel",
		name: "Spent Fuel",
		description: "A used pellet. A vat and enough acid will get some of the uranium back.",
		matter: "Solid",
		density: 235,
		metaColor: 0x6b7a52,
		colors: [[107, 122, 82, 255], [96, 110, 74, 255], [118, 134, 91, 255]],
	},
	{
		id: "deuterium",
		name: "Deuterium",
		description: "Heavy hydrogen. Fusion fuel, for a phase that is not written yet.",
		matter: "Gas",
		// Lighter than steam (25) so it rises through it.
		density: 15,
		metaColor: 0x9fd8ff,
		colors: [[159, 216, 255, 255], [186, 229, 255, 255]],
	},
	{
		id: "tritium",
		name: "Tritium",
		description: "Bred from depleted uranium beside a running reactor. The other half of fusion fuel.",
		matter: "Gas",
		density: 18,
		metaColor: 0xc4a2ff,
		colors: [[196, 162, 255, 255], [211, 185, 255, 255]],
	},
	{
		id: "plasma",
		name: "Plasma",
		description: "Fusing fuel, held in a magnetic bottle. Do not stand in it.",
		matter: "Wisp",
		density: 5,
		metaColor: 0xff8ad4,
		colors: [[255, 138, 212, 255], [255, 176, 226, 255], [255, 108, 198, 255]],
	},
];

const MatterType = safe(() => sandkit.enums.MatterType) || {};

// id -> numeric element type, for everything this mod touches (its own elements
// and the vanilla ones its recipes use).
const typeById = new Map();
// The reverse, used to recognise what fell into a vat.
const idByType = new Map();

function rememberType(id, type) {
	if (typeof type !== "number") return;
	typeById.set(id, type);
	idByType.set(type, id);
}

let registeredElements = 0;
for (const element of ELEMENTS) {
	const matterType = MatterType[element.matter];
	if (typeof matterType !== "number") {
		// Loud, because an element that fails to register leaves every later
		// element shifted by one - exactly the drift this list exists to avoid.
		console.error(`[${MOD_ID}] unknown matter type "${element.matter}" for element "${element.id}", aborting element registration`);
		break;
	}

	try {
		const result = api.elements.register({
			id: element.id,
			name: element.name,
			description: element.description,
			matterType,
			density: element.density,
			metaColor: element.metaColor,
			colors: { variants: element.colors },
		});
		rememberType(element.id, result && result.elementType);
		registeredElements++;
	} catch (e) {
		console.error(`[${MOD_ID}] element "${element.id}" failed to register:`, e);
		break;
	}
}

if (registeredElements !== ELEMENTS.length) {
	console.error(`[${MOD_ID}] only ${registeredElements}/${ELEMENTS.length} elements registered - recipes using the missing ones will be skipped`);
}

// Vanilla elements the recipes below need. `liquidGold` and `oil` come from the
// game's own internal mods, so they are looked up rather than assumed: a world
// without them simply loses the recipes that use them.
for (const id of ["water", "sand", "basalt", "sandium", "liquidGold", "oil", "steam"]) {
	const type = safe(() => api.elements.getTypeFromId(id));
	if (typeof type === "number") rememberType(id, type);
	else console.log(`[${MOD_ID}] vanilla element "${id}" is not available in this build; recipes using it are skipped`);
}

function typeOf(id) {
	return typeById.get(id);
}

// =================== MACHINE RECIPES ===================

// Ratios, not the 1:1 that contact recipes force. Outputs are capped at four
// items because that is how many cells a machine can drop into in one go.
const VAT_RECIPE_TABLE = [
	{ id: "acid", name: "Acid", inputs: { water: 3, sulfur: 1 }, outputs: { acid: 3 } },
	{ id: "doping", name: "Doping", inputs: { silicon: 3, liquidGold: 1 }, outputs: { dopedSilicon: 3 } },
	{ id: "etching", name: "Etching", inputs: { dopedSilicon: 2, acid: 2 }, outputs: { wafer: 1, water: 2 } },
	{ id: "leaching", name: "Leaching", inputs: { sandium: 6, acid: 3 }, outputs: { yellowcake: 2 } },
	{ id: "reprocessing", name: "Reprocessing", inputs: { spentFuel: 4, acid: 4 }, outputs: { yellowcake: 1 } },
];

// Enrichment is deliberately not a dice roll. A weighted output would make a
// uranium line's throughput a matter of luck, and this is a factory game: four
// cakes always give one enriched and three depleted, so a player can size a line
// on paper.
const CENTRIFUGE_RECIPE_TABLE = [
	{ id: "enrichment", name: "Enrichment", inputs: { yellowcake: 4 }, outputs: { enrichedUranium: 1, depletedUranium: 3 } },
];

// Recipes whose elements all exist, with their outputs pre-expanded into a flat
// list of element types - one entry per cell that will be created.
function buildRecipes(table, machineName) {
	const built = [];
	for (const recipe of table) {
		const ids = [...Object.keys(recipe.inputs), ...Object.keys(recipe.outputs)];
		const missing = ids.filter((id) => typeOf(id) === undefined);
		if (missing.length > 0) {
			console.log(`[${MOD_ID}] ${machineName} recipe "${recipe.id}" skipped, missing elements: ${missing.join(", ")}`);
			continue;
		}

		const outputTypes = [];
		for (const [id, count] of Object.entries(recipe.outputs)) {
			for (let i = 0; i < count; i++) outputTypes.push(typeOf(id));
		}
		if (outputTypes.length > OUTPUT_W) {
			console.error(`[${MOD_ID}] ${machineName} recipe "${recipe.id}" produces ${outputTypes.length} items but only ${OUTPUT_W} can be dropped at once; skipped`);
			continue;
		}

		built.push({ id: recipe.id, name: recipe.name, inputs: recipe.inputs, outputs: recipe.outputs, outputTypes });
	}
	return built;
}

// What a machine will hold of one ingredient: two batches of the hungriest recipe
// that uses it. Anything not in here is left alone, so a misrouted belt clogs the
// cavity visibly instead of vanishing.
function buildCaps(recipes) {
	const caps = new Map();
	for (const recipe of recipes) {
		for (const [id, need] of Object.entries(recipe.inputs)) {
			caps.set(id, Math.max(caps.get(id) || 0, need * INTAKE_BATCHES));
		}
	}
	return caps;
}

// Smelter recipes as data, so the same table drives both the registration and the
// hover tooltips. `setting` decides which of them are actually registered.
const SMELTER_TABLE = [
	{ input: "sand", outputs: [{ id: "silicon", chance: 0.8 }], gate: "sandRecipe" },
	{ input: "oil", outputs: [{ id: "sulfur", chance: 0.7 }] },
	{ input: "basalt", outputs: [{ id: "sulfur", chance: 0.35 }], gate: "basaltRecipe" },
];

// Display names for the hover tooltip. Mod elements carry the name we gave them;
// vanilla ones are asked of the game so they read the way the player sees them
// everywhere else.
const LABELS = new Map();
for (const element of ELEMENTS) LABELS.set(element.id, element.name);
for (const id of typeById.keys()) {
	if (LABELS.has(id)) continue;
	const key = `elements|${id}|name`;
	const translated = safe(() => api.i18n.t(key));
	LABELS.set(id, typeof translated === "string" && translated !== key && !translated.startsWith("[") ? translated : id);
}

function label(id) {
	return LABELS.get(id) || id;
}

// =================== MACHINES ===================

// Both machines are the same device with different tables: an open-topped 4x4
// vessel that swallows what falls in, holds it in `structure.data.buffer`, and
// drops the product out of the bottom for an energy fee.
const MACHINES = [
	{
		id: VAT,
		sprite: VAT,
		file: "vat.png",
		name: "Chemical Vat",
		short: "Vat",
		description:
			"An open-topped vessel that mixes what you drop into it.\n\nFeed ingredients in from above - into the opening or onto the rim, either works. When a full set is inside, the vat reacts and drops the product out of the bottom, so leave the cells underneath clear.\n\nNothing in this mod reacts on contact: mixing happens inside a machine you fed on purpose, never in a puddle.",
		energySetting: "energyPerReaction",
		energyDefault: 40,
		recipes: buildRecipes(VAT_RECIPE_TABLE, "vat"),
	},
	{
		id: CENTRIFUGE,
		sprite: CENTRIFUGE,
		file: "centrifuge.png",
		name: "Centrifuge",
		short: "Centrifuge",
		description:
			"Spins yellowcake into the fissile part and the rest.\n\nFour Yellowcake become one Enriched Uranium and three Depleted Uranium - always, no luck involved. It draws far more power than a vat, and like a vat it drops its output downwards.",
		energySetting: "energyPerEnrichment",
		energyDefault: 400,
		recipes: buildRecipes(CENTRIFUGE_RECIPE_TABLE, "centrifuge"),
	},
	{
		id: REACTOR,
		sprite: REACTOR,
		file: "reactor.png",
		name: "Reactor Core",
		short: "Reactor",
		description:
			"Burns fuel pellets and turns the heat into power.\n\nDrop Fuel Pellets in from above. Water it draws from up to three cells out on either side, so a pool beside it feeds it and the space underneath can stay dry for the waste to drop into. Spent Fuel drops out of the bottom, into water if that is what is below it.\n\nTwo ways to take the power out. Build Turbine Sections against it and they convert heat straight into grid energy. Without them the core vents steam upwards instead, for ordinary Steam Turbines - a cheaper route, but a vent can only pass so much steam, so it cannot carry a core at full output.\n\nIt cannot break. Run it too hot and it throttles itself, wasting fuel until it cools.",
		// The reactor pays no energy fee: it is a generator, and its own cycle is
		// the cost model. `energyCost` is still asked for it, so this is zero.
		energySetting: "reactorNoCost",
		energyDefault: 0,
		recipes: [],
		// Not a recipe machine: the intake caps are declared rather than derived,
		// because what it swallows is decided by the thermal cycle below.
		intake: { fuelPellet: 4, water: 24 },
		reactor: true,
		sideIntake: true,
	},
];

// The turbine section is a plain block: no cavity, no processing of its own. The
// core finds the ones touching it and pays out through them, which keeps the
// whole multiblock check to "is there a turbine on this side".
const TURBINE_SHAPE = [
	[1, 1, 1, 1],
	[1, 1, 1, 1],
	[1, 1, 1, 1],
	[1, 1, 1, 1],
];

for (const machine of MACHINES) {
	machine.caps = machine.intake ? new Map(Object.entries(machine.intake)) : buildCaps(machine.recipes);
}

function capacityOf(machine, id) {
	return machine.caps.get(id) || 0;
}

// =================== STRUCTURES ===================

for (const machine of MACHINES) {
	// The tooltip string is built by the mod and passed through verbatim, so the
	// template is just the parameter.
	safe(() => api.i18n.register("en", { [`structures|${machine.id}|status`]: "{summary}" }));

	try {
		await api.sprites.loadFromMod(machine.sprite, machine.file);
	} catch (e) {
		// Survivable: the machine still works, it just draws as nothing - which reads
		// as a much stranger bug than a missing texture, so it gets shouted about.
		console.error(`[${MOD_ID}] ${machine.file} failed to load, ${machine.name} will be invisible:`, e);
	}

	// Registered unconditionally, even when the mod is switched off, because
	// skipping it would turn every already-built machine into an unknown structure
	// type in the save. The `enabled` setting gates behaviour instead.
	try {
		api.structures.register({
			id: machine.id,
			name: machine.name,
			description: machine.description,
			categoryKey: "production",
			// Built in rows along a belt, and never rotated: the opening is at the
			// top, and a rotated bucket would be a sealed box.
			buildModes: [{ type: "line", directions: ["horizontal"] }],
			variants: [{ id: machine.id, angles: [0] }],
			render: {
				imageName: machine.sprite,
				size: { width: 16, height: 16 },
				offset: { x: 0, y: 0 },
				ui: { outline: true },
			},
			shape: machine.shape || VAT_SHAPE,
			defaultData: { buffer: {} },
			// Hovering a structure with the grabber shows its custom tooltip - the
			// same route the Thermal Buffer uses for its temperature, which declares a
			// `dataFieldIconValue` (one number out of `structure.data`). These have a
			// whole buffer to report, so they use `dataFieldMessage`, which
			// substitutes fields of `structure.data` into a translated string. A
			// non-numeric field is passed through as-is, so `data.summary` can be a
			// ready-made sentence.
			//
			// The API also offers `getTooltipData`, a function called at hover time,
			// and it is a trap for mods: at startup the game does
			// `postAll([RegisterModStructures, sandkit.mods.structures])`, and
			// structured clone throws on functions. That kills world init after every
			// mod has loaded - the game hangs on "Compiling shaders..." with a clean
			// console. (`draw` is the one function the game strips out itself.)
			tooltipHover: {
				type: "custom",
				dataFieldMessage: {
					messageKey: `structures|${machine.id}|status`,
					fields: [{ field: "summary", param: "summary", fallback: "" }],
				},
			},
		});
	} catch (e) {
		console.error(`[${MOD_ID}] ${machine.name} registration failed:`, e);
	}

	// Conductor, not storage: these consume energy and store none of their own.
	// Registering as storage would give them a phantom capacity that generators
	// fill and nothing ever drains. This cannot be undone at runtime, so it is
	// never wrapped in a quiet helper.
	//
	// The reactor is deliberately left off the grid entirely. It neither draws nor
	// delivers power - its Turbine Sections do that - and a conductor in the middle
	// of a build silently bridges networks that the player wired separately.
	if (!machine.reactor) {
		try {
			api.energy.registerType(machine.id, "conductor");
		} catch (e) {
			console.error(`[${MOD_ID}] energy grid registration failed, ${machine.name} cannot draw power:`, e);
		}
	}
}

// The turbine section is registered on its own: it has no buffer, no processing
// and no recipes - the core next to it does all the work and pays out through it.
try {
	await api.sprites.loadFromMod(TURBINE, "turbine.png");
} catch (e) {
	console.error(`[${MOD_ID}] turbine.png failed to load, the Turbine Section will be invisible:`, e);
}

try {
	api.structures.register({
		id: TURBINE,
		name: "Turbine Section",
		description:
			"Bolts onto a Reactor Core and turns its heat straight into grid energy.\n\nBuild it against the core, or against another section - they chain, so a bank of any shape works. Each section carries its own share of the core's heat, and the core's output is the ceiling, so extra sections are never wasted: they just idle.\n\nStores nothing itself: wire it to a Power Brick or an Energy Connector network, or the heat has nowhere to go.",
		categoryKey: "energy",
		buildModes: [{ type: "line", directions: ["horizontal", "vertical"] }],
		variants: [{ id: TURBINE, angles: [0] }],
		render: {
			imageName: TURBINE,
			size: { width: 16, height: 16 },
			offset: { x: 0, y: 0 },
			ui: { outline: true },
		},
		shape: TURBINE_SHAPE,
		// Reuses the vanilla turbine hall ambience, so a reactor building sounds
		// like machinery rather than silence.
		ambienceGroup: "steamTurbines",
	});
} catch (e) {
	console.error(`[${MOD_ID}] Turbine Section registration failed:`, e);
}

try {
	api.energy.registerType(TURBINE, "conductor");
} catch (e) {
	console.error(`[${MOD_ID}] energy grid registration failed, Turbine Sections cannot deliver power:`, e);
}

// =================== MACHINE BEHAVIOUR ===================

function energyCost(machine) {
	return Math.max(0, setting(machine.energySetting, machine.energyDefault));
}

// `commit` validates the whole batch and applies it atomically, returning false if
// any cell no longer holds what we expected. It throws on malformed input, which
// would be our bug, so it is logged rather than swallowed.
function commit(ctx, mutations) {
	try {
		return ctx.commit(mutations) === true;
	} catch (e) {
		console.error(`[${MOD_ID}] vat commit failed:`, e);
		return false;
	}
}

function held(buffer, id) {
	const value = buffer[id];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// The cells a vat draws from: its own cavity, plus the row resting on its top
// edge. The second one is deliberate redundancy - the block grid works in 4x4
// tiles, and whether elements settle inside a partially solid tile is behaviour
// this mod cannot verify without running the game. Reading the row above as well
// means a vat still takes its ingredients the way a vanilla Smelter does (you
// drop them on top) even if the cavity turns out not to hold anything.
function intakeCells(machine, structure) {
	const cells = [];
	for (let row = 0; row < CAVITY_H; row++) {
		for (let column = 0; column < CAVITY_W; column++) {
			cells.push({ cellX: structure.x + CAVITY_X + column, cellY: structure.y + CAVITY_Y + row });
		}
	}
	for (let column = 0; column < OUTPUT_W; column++) {
		cells.push({ cellX: structure.x + column, cellY: structure.y - 1 });
	}

	// Machines that need a liquid also draw from the cells against their flanks.
	//
	// Without this a reactor is unfeedable: a Liquid Vent has to sit on a pipe and
	// cannot be placed inside another structure, so there is no way to aim water
	// into a 2-cell mouth. Drawing from the sides means the player can just stand
	// the reactor in a pool - or vent water beside it and let it flow in.
	if (machine.sideIntake) {
		// Water is drawn from wings on either side - the full height of the machine
		// plus the floor line beside it - and deliberately NOT from the cells
		// directly underneath.
		//
		// Those two zones were fighting each other: waste drops downwards, so the
		// space under a reactor has to stay dry, but that was also where the water
		// was read from. Draining the puddle to let waste out cut the water supply.
		// Now a pool beside the reactor feeds it while the space below stays clear
		// for a belt.
		for (let reach = 1; reach <= WATER_REACH; reach++) {
			for (let row = 0; row <= 4; row++) {
				cells.push({ cellX: structure.x - reach, cellY: structure.y + row });
				cells.push({ cellX: structure.x + 3 + reach, cellY: structure.y + row });
			}
		}
	}
	return cells;
}

// Pulls whatever is lying in those cells into the structure's buffer. The buffer
// lives in `structure.data`, which is saved with the world, so a half-fed vat
// survives a reload.
function swallow(machine, structure, ctx, buffer) {
	const removals = [];
	const taken = Object.create(null);

	for (const { cellX, cellY } of intakeCells(machine, structure)) {
		const type = safe(() => ctx.getElementTypeAtCell(cellX, cellY));
		if (typeof type !== "number") continue;

		const id = idByType.get(type);
		if (id === undefined) continue;
		const capacity = capacityOf(machine, id);
		if (capacity === 0) continue;
		if (held(buffer, id) + (taken[id] || 0) >= capacity) continue;

		removals.push({ kind: "remove", cellX, cellY, expectedElementType: type });
		taken[id] = (taken[id] || 0) + 1;
	}

	if (removals.length === 0) return null;
	if (!commit(ctx, removals)) return null;

	for (const id of Object.keys(taken)) buffer[id] = held(buffer, id) + taken[id];
	return taken;
}

function hasIngredients(buffer, recipe) {
	for (const [id, count] of Object.entries(recipe.inputs)) {
		if (held(buffer, id) < count) return false;
	}
	return true;
}

// The row directly below the floor. A vat sitting on a foundation has nowhere to
// put its product, so it holds the reaction instead of destroying anything.
function freeOutputCells(structure, ctx, needed) {
	const cells = [];
	for (let column = 0; column < OUTPUT_W && cells.length < needed; column++) {
		const cellX = structure.x + column;
		const cellY = structure.y + OUTPUT_Y;
		if (safe(() => ctx.isCellEmpty(cellX, cellY)) === true) cells.push({ cellX, cellY });
	}
	return cells;
}

function react(machine, structure, ctx, buffer) {
	for (const recipe of machine.recipes) {
		if (!hasIngredients(buffer, recipe)) continue;

		const cells = freeOutputCells(structure, ctx, recipe.outputTypes.length);
		if (cells.length < recipe.outputTypes.length) continue;

		// Energy first, because a failed commit can be compensated but a created
		// product cannot be un-created.
		const cost = energyCost(machine);
		if (cost > 0 && !safe(() => api.energy.consume(cost, { allOrNothing: true }), 0)) return null;

		const created = commit(
			ctx,
			recipe.outputTypes.map((elementType, index) => ({
				kind: "create",
				cellX: cells[index].cellX,
				cellY: cells[index].cellY,
				elementType,
			}))
		);
		if (!created) {
			// Rare: the simulation filled an output cell between the check and the
			// commit. Push the charge back into the grid at the vat rather than
			// pocketing it.
			if (cost > 0) safe(() => api.energy.addAtCell(structure.x, structure.y, cost));
			return null;
		}

		for (const [id, count] of Object.entries(recipe.inputs)) buffer[id] = held(buffer, id) - count;
		return recipe;
	}
	return null;
}

// =================== HOVER TOOLTIP ===================

// Counts the free cells under the vat from the main API, because the tooltip runs
// outside `process()` and has no processor context.
function freeOutputCount(structure) {
	let free = 0;
	for (let column = 0; column < OUTPUT_W; column++) {
		if (safe(() => api.world.isCellEmptyAtCell(structure.x + column, structure.y + OUTPUT_Y)) === true) free++;
	}
	return free;
}

// The recipe the vat is closest to completing, so the tooltip can say what it is
// waiting for rather than just listing contents. A finished recipe always wins
// over a partly filled one.
function bestRecipe(machine, buffer) {
	let best = null;
	let bestScore = -1;

	for (const recipe of machine.recipes) {
		let have = 0;
		let total = 0;
		let ready = true;

		for (const [id, need] of Object.entries(recipe.inputs)) {
			have += Math.min(held(buffer, id), need);
			total += need;
			if (held(buffer, id) < need) ready = false;
		}
		if (have === 0) continue;

		const score = have / total + (ready ? 1 : 0);
		if (score > bestScore) {
			bestScore = score;
			best = { recipe, ready };
		}
	}
	return best;
}

function tooltipText(machine, structure) {
	if (!structure || typeof structure.x !== "number") return machine.short;

	const stored = structure.data && typeof structure.data.buffer === "object" ? structure.data.buffer : {};
	const contents = Object.keys(stored)
		.filter((id) => held(stored, id) > 0)
		.sort()
		.map((id) => `${label(id)} ${held(stored, id)}/${capacityOf(machine, id)}`);

	const parts = [contents.length > 0 ? contents.join(" · ") : "empty"];

	// Deliberately no "switched off" state: this string is written from
	// `process()`, and the engine does not run `process()` on a machine the player
	// has switched off - the line would freeze at whatever it said last and lie.
	const best = bestRecipe(machine, stored);
	if (best && !best.ready) {
		const missing = Object.entries(best.recipe.inputs)
			.map(([id, need]) => ({ id, short: need - held(stored, id) }))
			.filter((entry) => entry.short > 0)
			.map((entry) => `${entry.short} ${label(entry.id)}`);
		parts.push(`${best.recipe.name}: needs ${missing.join(", ")}`);
	} else if (best && freeOutputCount(structure) < best.recipe.outputTypes.length) {
		// The most confusing failure this machine has: full, powered, and idle
		// because there is nowhere to drop the product. Worth naming outright.
		parts.push(`${best.recipe.name} ready — outlet blocked`);
	} else if (best) {
		parts.push(`${best.recipe.name} ready`);
	}

	return `${machine.short}: ${parts.join(" | ")}`;
}

// =================== PERIODIC PROCESSING ===================

let lastLogMs = 0;

function processMachine(machine, structure, ctx) {
	if (!isEnabled()) return;
	if (!structure || typeof structure.x !== "number") return;

	const data = structure.data || {};
	const buffer = data.buffer && typeof data.buffer === "object" ? Object.assign({}, data.buffer) : {};

	const taken = swallow(machine, structure, ctx, buffer);
	// One reaction per tick keeps a vat's throughput readable: 500 ms per batch,
	// no matter how full it is.
	const reacted = react(machine, structure, ctx, buffer);

	// The hover text is data, not a callback (see the tooltip note on the structure
	// definition), so it is recomputed here. It can change without the buffer
	// changing - a belt clearing the cells under the vat unblocks the outlet - so
	// this runs even on an otherwise idle tick.
	const summary = tooltipText(machine, Object.assign({}, structure, { data: { buffer } }));
	const summaryChanged = !structure.data || structure.data.summary !== summary;

	if (!taken && !reacted && !summaryChanged) return;

	// setData is the supported way to write structure state - it also propagates
	// to the simulation workers, which is what makes it survive a save.
	safe(() => api.structures.setData(structure, { buffer, summary }));
	// Mirror it for `building:removed`, which fires after the structure is gone.
	lastKnownBuffer.set(cellKey(structure.x, structure.y), Object.assign({}, buffer));

	if (!debugLog()) return;
	const now = safe(() => api.time.getTimeMs(), 0) || 0;
	if (now - lastLogMs < 1000) return;
	lastLogMs = now;
	const contents = Object.entries(buffer)
		.filter(([, count]) => count > 0)
		.map(([id, count]) => `${id}:${count}`)
		.join(" ");
	console.log(
		`[${MOD_ID}] ${machine.short} ${structure.x},${structure.y}` +
			(taken ? ` swallowed ${Object.entries(taken).map(([id, n]) => `${id}x${n}`).join(" ")}` : "") +
			(reacted ? ` reacted ${reacted.id}` : "") +
			` | holding ${contents || "nothing"}`
	);
}

// =================== REACTOR ===================

function reactorHeatRate() {
	return Math.max(0, setting("reactorHeatPerSecond", 3000));
}

function turbinePower() {
	return Math.max(0, setting("turbinePowerPerSecond", 1000));
}

// Output falls off above SAFE and reaches zero at CRITICAL. Fuel keeps burning
// through it, so running hot is a waste rather than a disaster.
function heatEfficiency(heat) {
	if (heat <= HEAT_SAFE) return 1;
	if (heat >= HEAT_CRITICAL) return 0;
	return 1 - (heat - HEAT_SAFE) / (HEAT_CRITICAL - HEAT_SAFE);
}

// Every cell that touches the core's 4x4 footprint, walking the whole perimeter.
function perimeterCells(structure) {
	const cells = [];
	for (let i = 0; i < 4; i++) {
		cells.push({ cellX: structure.x + i, cellY: structure.y - 1 });      // above
		cells.push({ cellX: structure.x + i, cellY: structure.y + 4 });      // below
		cells.push({ cellX: structure.x - 1, cellY: structure.y + i });      // left
		cells.push({ cellX: structure.x + 4, cellY: structure.y + i });      // right
	}
	return cells;
}

// Turbine sections connected to the core, walking outwards: sections touching the
// core, then sections touching those, and so on. Heat travels along the bank.
//
// Two earlier versions were too strict. Probing four fixed points at +/-4 cells
// missed anything not aligned exactly with the core; walking only the core's own
// perimeter still counted just the first section of each column, so a bank of two
// per side reported two instead of four. Chaining lets the player lay turbines out
// however the terrain allows.
//
// There is no balance risk in being generous: the core's heat is the ceiling, so
// sections beyond what it produces simply get nothing.
const MAX_TURBINE_CHAIN = 16;

function attachedTurbines(structure) {
	const found = new Map();
	const queue = [{ x: structure.x, y: structure.y, isCore: true }];
	const seen = new Set([cellKey(structure.x, structure.y)]);

	while (queue.length > 0 && found.size < MAX_TURBINE_CHAIN) {
		const current = queue.shift();
		for (const cell of perimeterCells({ x: current.x, y: current.y })) {
			const neighbour = safe(() => api.structures.getAtCell(cell.cellX, cell.cellY));
			if (!neighbour || neighbour.type !== TURBINE) continue;

			const key = cellKey(neighbour.x, neighbour.y);
			if (seen.has(key)) continue;
			seen.add(key);
			found.set(key, { cellX: neighbour.x, cellY: neighbour.y });
			queue.push({ x: neighbour.x, y: neighbour.y });
		}
	}
	return [...found.values()];
}

// Where steam can leave: the mouth of the cavity and the row directly above the
// core. Steam rises, so it goes looking for whatever turbine the player parked
// overhead. Six cells is also the hard ceiling on the steam route's throughput.
function steamCells(structure) {
	const cells = [];
	for (let column = 0; column < CAVITY_W; column++) {
		cells.push({ cellX: structure.x + CAVITY_X + column, cellY: structure.y + CAVITY_Y });
	}
	for (let column = 0; column < OUTPUT_W; column++) {
		cells.push({ cellX: structure.x + column, cellY: structure.y - 1 });
	}
	return cells;
}

function ventSteam(structure, ctx, buffer, budget) {
	const steamType = typeOf("steam");
	if (steamType === undefined || budget <= 0) return 0;

	const mutations = [];
	for (const cell of steamCells(structure)) {
		if (mutations.length >= budget) break;
		if (held(buffer, "water") - mutations.length <= 0) break;
		if (safe(() => ctx.isCellEmpty(cell.cellX, cell.cellY)) !== true) continue;
		mutations.push({ kind: "create", cellX: cell.cellX, cellY: cell.cellY, elementType: steamType });
	}

	if (mutations.length === 0 || !commit(ctx, mutations)) return 0;
	buffer.water = held(buffer, "water") - mutations.length;
	return mutations.length;
}

// Drops one spent pellet out of the bottom, the same way the other machines
// deliver. If there is nowhere to put it the waste stays counted and the core
// keeps running - it is not worth stalling a reactor over litter.
function ejectWaste(structure, ctx) {
	const wasteType = typeOf("spentFuel");
	if (wasteType === undefined) return false;

	// Below first, as with every other machine. But a reactor standing in a pool
	// has no dry cell under it, so the flanks and the row above are tried too -
	// otherwise waste would pile up unspendable in a perfectly good reactor.
	const candidates = [];
	for (let column = 0; column < OUTPUT_W; column++) {
		candidates.push({ cellX: structure.x + column, cellY: structure.y + OUTPUT_Y });
	}
	for (let row = 3; row >= 0; row--) {
		candidates.push({ cellX: structure.x - 1, cellY: structure.y + row });
		candidates.push({ cellX: structure.x + 4, cellY: structure.y + row });
	}
	// Never upwards: anything dropped on the roof falls straight back down the
	// throat. A reactor standing in a full pool simply holds its waste, and the
	// tooltip says so.

	for (const cell of candidates) {
		if (safe(() => ctx.isCellEmpty(cell.cellX, cell.cellY)) !== true) continue;
		if (commit(ctx, [{ kind: "create", cellX: cell.cellX, cellY: cell.cellY, elementType: wasteType }])) return true;
	}

	// Nothing dry left - drop it into the cooling water instead. `create` insists
	// on an empty cell, so the water is swapped for the pellet; the pool refills
	// the gap immediately, and the waste sinks (density 235 against water's 100)
	// where a belt underneath can collect it.
	const waterType = typeOf("water");
	if (waterType === undefined) return false;

	for (const cell of candidates) {
		if (safe(() => ctx.getElementTypeAtCell(cell.cellX, cell.cellY)) !== waterType) continue;
		const swapped = commit(ctx, [
			{ kind: "replace", cellX: cell.cellX, cellY: cell.cellY, expectedElementType: waterType, elementType: wasteType },
		]);
		if (swapped) return true;
	}
	return false;
}

function processReactor(machine, structure, ctx) {
	if (!isEnabled()) return;
	if (!structure || typeof structure.x !== "number") return;

	const data = structure.data || {};
	const buffer = data.buffer && typeof data.buffer === "object" ? Object.assign({}, data.buffer) : {};

	swallow(machine, structure, ctx, buffer);

	let heat = typeof data.heat === "number" && Number.isFinite(data.heat) ? data.heat : 0;
	let burned = typeof data.burned === "number" && Number.isFinite(data.burned) ? data.burned : 0;
	let waste = typeof data.waste === "number" && Number.isFinite(data.waste) ? data.waste : 0;

	const turbines = attachedTurbines(structure);

	// --- burn, at the rate the heat can actually leave ---
	//
	// The core throttles itself to what its heat sinks can carry, rather than
	// running flat out and cooking. That makes a pellet worth a fixed amount of
	// energy (rate x PELLET_SECONDS) no matter how it is drained: turbine sections
	// burn it in a minute, a bare steam vent takes far longer and wastes nothing.
	// It also means "no turbines and no water" is simply an idle reactor, not a
	// ruined one.
	const efficiency = heatEfficiency(heat);
	const headroom = Math.max(0, HEAT_SAFE - heat);
	const produced = Math.min(reactorHeatRate() * efficiency * TICK_SECONDS, headroom);
	const burning = held(buffer, "fuelPellet") > 0 && produced > 0;

	if (burning) {
		heat += produced;
		// Fuel is spent in proportion to heat produced, not to time.
		burned += produced / (reactorHeatRate() * PELLET_SECONDS);
		while (burned >= 1 && held(buffer, "fuelPellet") > 0) {
			burned -= 1;
			buffer.fuelPellet = held(buffer, "fuelPellet") - 1;
			waste += 1;
		}
	}

	// --- turbine sections take heat straight to the grid ---
	let delivered = 0;
	if (turbines.length > 0 && heat > 0) {
		const perTurbine = turbinePower() * TICK_SECONDS;
		for (const turbine of turbines) {
			if (heat <= 0) break;
			const wanted = Math.min(perTurbine, heat);
			if (wanted <= 0) continue;
			// Returns what the network actually accepted, so a full battery leaves
			// the heat in the core instead of pretending it was used.
			const accepted = safe(() => api.energy.addAtCell(turbine.cellX, turbine.cellY, wanted), 0) || 0;
			heat -= accepted;
			delivered += accepted;
		}
	}

	// --- water carries the rest away as steam ---
	let vented = 0;
	if (heat > 0 && held(buffer, "water") > 0) {
		const budget = Math.min(
			Math.floor(STEAM_PER_SECOND * TICK_SECONDS),
			Math.floor(heat / HEAT_PER_STEAM),
			held(buffer, "water")
		);
		vented = ventSteam(structure, ctx, buffer, budget);
		heat -= vented * HEAT_PER_STEAM;
	}

	// --- idle losses ---
	if (!burning) heat = Math.max(0, heat - HEAT_IDLE_LOSS * TICK_SECONDS);
	heat = Math.max(0, heat);

	// --- waste ---
	if (waste >= 1 && ejectWaste(structure, ctx)) waste -= 1;

	reactorEffects(structure, delivered);
	const summary = reactorSummary(buffer, heat, turbines.length, delivered, vented, burning, waste);
	const changed =
		summary !== data.summary ||
		heat !== data.heat ||
		waste !== data.waste ||
		burned !== data.burned ||
		JSON.stringify(buffer) !== JSON.stringify(data.buffer || {});
	if (!changed) return;

	safe(() => api.structures.setData(structure, { buffer, heat, burned, waste, summary }));
	lastKnownBuffer.set(cellKey(structure.x, structure.y), Object.assign({}, buffer));

	if (!debugLog()) return;
	const now = safe(() => api.time.getTimeMs(), 0) || 0;
	if (now - lastLogMs < 2000) return;
	lastLogMs = now;
	console.log(
		`[${MOD_ID}] reactor ${structure.x},${structure.y} heat=${Math.round(heat)} fuel=${held(buffer, "fuelPellet")} ` +
			`water=${held(buffer, "water")} turbines=${turbines.length} delivered=${Math.round(delivered / TICK_SECONDS)}/s steam=${vented}`
	);
}

// A reactor running flat out sits at zero heat - everything it makes leaves
// immediately - which reads as "dead machine" without something to look at. These
// are the same tricks the vanilla generators use, rate limited per core.
const lastReactorEffect = new Map();

function reactorEffects(structure, delivered) {
	if (delivered <= 0) return;
	if (setting("showEffects", true) !== true) return;

	const now = safe(() => api.time.getTimeMs(), 0) || 0;
	const key = cellKey(structure.x, structure.y);
	const previous = lastReactorEffect.get(key);
	if (previous !== undefined && now - previous < 600) return;
	if (lastReactorEffect.size > 512) lastReactorEffect.clear();
	lastReactorEffect.set(key, now);

	const worldX = 4 * structure.x + 8;
	const worldY = 4 * structure.y + 8;

	safe(() =>
		api.effects.createParticlesAtWorld(worldX, worldY, {
			count: 2,
			minSpeed: 8,
			maxSpeed: 22,
			color: 0x8fe07f,
			minSize: 0.3,
			maxSize: 0.7,
			minLifetime: 0.4,
			maxLifetime: 0.9,
		})
	);
	safe(() =>
		api.effects.createLightAtWorld(worldX, worldY, {
			brightness: 0.5,
			durationMs: 650,
			size: 46,
			color: [0.55, 1, 0.5, 1],
			decay: "linear",
			priority: -1,
			noopIfFull: true,
		})
	);
}

function reactorSummary(buffer, heat, turbines, delivered, vented, burning, waste) {
	const parts = [`${Math.round(heat)} heat`];

	if (held(buffer, "fuelPellet") === 0) parts.push("no fuel");
	else if (!burning) parts.push("idle — nothing is taking the heat away");
	else if (heatEfficiency(heat) < 1) parts.push(`hot — ${Math.round(heatEfficiency(heat) * 100)}% output`);
	else parts.push("burning");

	parts.push(`${held(buffer, "fuelPellet")} fuel · ${held(buffer, "water")} water`);

	if (waste >= 1) parts.push(`${Math.floor(waste)} spent fuel stuck inside`);

	if (turbines > 0 && delivered <= 0 && heat > 0) {
		// The section is bolted on and the core is hot, but the network took
		// nothing: either no wire runs to a battery, or everything downstream is
		// already full. Both look identical from here, so say both.
		parts.push(`${turbines} turbine${turbines === 1 ? "" : "s"}: grid took nothing — unwired or full`);
	} else if (turbines > 0) parts.push(`${turbines} turbine${turbines === 1 ? "" : "s"}: ${Math.round(delivered / TICK_SECONDS)}/s`);
	else if (vented > 0) parts.push(`venting steam`);
	else if (heat > 0) parts.push("no turbines, no water — heat is going nowhere");

	return `Reactor: ${parts.join(" | ")}`;
}

// =================== GIVING THE CONTENTS BACK ===================

// A demolished vat has to hand back what it was holding, or feeding one becomes a
// gamble. `building:removed` only carries the position and the type - the
// structure, and with it `data.buffer`, is already gone by then - so the last
// known buffer of every vat is mirrored here, keyed by cell.
const lastKnownBuffer = new Map();

function cellKey(cellX, cellY) {
	return `${cellX},${cellY}`;
}

// Cells to spill into: the vat's own 4x4 footprint plus the row above it, filled
// from the bottom up. `createAtCellWhenIdle` skips cells that are not empty, so
// terrain and leftovers are never overwritten.
function spill(cellX, cellY, buffer) {
	const cells = [];
	for (let row = 3; row >= -1; row--) {
		for (let column = 0; column < 4; column++) cells.push({ x: cellX + column, y: cellY + row });
	}

	let index = 0;
	let dropped = 0;
	for (const [id, count] of Object.entries(buffer || {})) {
		const type = typeOf(id);
		if (type === undefined) continue;
		for (let n = 0; n < count && index < cells.length; n++) {
			const cell = cells[index++];
			safe(() => api.elements.createAtCellWhenIdle(cell.x, cell.y, type));
			dropped++;
		}
	}
	if (dropped > 0 && debugLog()) console.log(`[${MOD_ID}] vat at ${cellX},${cellY} demolished, spilled ${dropped} item(s)`);
}

function releaseAt(cellX, cellY) {
	const key = cellKey(cellX, cellY);
	const buffer = lastKnownBuffer.get(key);
	if (!buffer) return;
	lastKnownBuffer.delete(key);
	spill(cellX, cellY, buffer);
}

safe(() =>
	api.events.on("building:removed", (payload) => {
		if (!payload || !isMachineId(payload.structureId)) return;
		releaseAt(payload.x, payload.y);
	})
);

// A fresh vat is empty, so a stale mirror left at that cell must not be spilled
// when this one is taken down.
safe(() =>
	api.events.on("building:placed", (payload) => {
		const structure = payload && payload.structure;
		if (!structure || !isMachineId(structure.type)) return;
		lastKnownBuffer.delete(cellKey(structure.x, structure.y));
	})
);

// Bulk demolition reports differently depending on how it was done, and the two
// shapes carry different fields - hence both.
safe(() =>
	api.events.on("structures:removed", (payload) => {
		const removed = (payload && (payload.structures || payload.removed)) || [];
		for (const entry of removed) {
			if (!entry) continue;
			if (entry.type !== undefined && !isMachineId(entry.type)) continue;
			releaseAt(entry.x, entry.y);
		}
	})
);

// A vat built before the mirror existed (a loaded save) would spill nothing until
// its first tick, so the mirror is seeded when the world is ready.
safe(() =>
	api.events.on("game:ready", () => {
		lastKnownBuffer.clear();
		for (const machine of MACHINES) {
			safe(() =>
				api.structures.forEachOfType(machine.id, (structure) => {
					const buffer = structure && structure.data && structure.data.buffer;
					if (buffer && typeof buffer === "object") lastKnownBuffer.set(cellKey(structure.x, structure.y), Object.assign({}, buffer));
				})
			);
		}
	})
);

// One periodic processor per structure type; a second registration for the same
// structure throws, so this is never wrapped in a quiet helper.
try {
	for (const machine of MACHINES) {
		api.structures.processing.register(machine.id, {
			structureType: machine.id,
			intervalMs: PROCESS_INTERVAL_MS,
			// One processor per structure type, each closed over its own machine.
			// The reactor runs a thermal cycle rather than a recipe table.
			process: (structure, ctx) =>
				machine.reactor ? processReactor(machine, structure, ctx) : processMachine(machine, structure, ctx),
		});
	}
} catch (e) {
	console.error(`[${MOD_ID}] processing registration failed, machines will stand there doing nothing:`, e);
}

// =================== SMELTER RECIPES ===================

// The vanilla Smelter melts whatever is lying on top of it, fuelled by heat from a
// Thermal Buffer or lava. Its recipes are one input to weighted outputs, and there
// can only be one recipe per input - which is why the sand recipe is a setting:
// claiming sand means no other mod can smelt it.
// Recipes that were actually registered - the tooltips below describe these and
// only these, so a recipe switched off in the settings is not advertised.
const ACTIVE_SMELTER = [];

for (const recipe of SMELTER_TABLE) {
	// A registered recipe cannot be withdrawn at runtime, so a mod that starts
	// switched off stays out of the Smelter's tables entirely rather than
	// pretending to be inert. Re-enabling therefore needs a restart, which the
	// setting description says.
	if (!isEnabled()) break;
	if (recipe.gate && !setting(recipe.gate, true)) continue;

	const input = typeOf(recipe.input);
	if (input === undefined) continue;

	const resolved = recipe.outputs
		.map(({ id, chance }) => ({ elementType: typeOf(id), chance }))
		.filter((output) => output.elementType !== undefined);
	const description = `${recipe.input} -> ${recipe.outputs.map((o) => `${o.id} ${Math.round(o.chance * 100)}%`).join(", ")}`;

	if (resolved.length !== recipe.outputs.length) {
		console.log(`[${MOD_ID}] smelter recipe "${description}" skipped, an output element is missing`);
		continue;
	}

	try {
		api.structures.recipes.register("smelter", { input, outputs: resolved });
		ACTIVE_SMELTER.push(recipe);
		console.log(`[${MOD_ID}] smelter recipe registered: ${description}`);
	} catch (e) {
		console.error(`[${MOD_ID}] smelter recipe "${description}" failed to register:`, e);
	}
}

// =================== FUEL PRESS (VANILLA SYNTHESIZER) ===================

// The vanilla Synthesizer (the Aurixite Crystallizer) collects 16 particles of one
// element inside itself and converts the batch for ~800 energy. That is exactly a
// fuel press, so pellets reuse it instead of adding a third machine.
//
// The engine refuses a synthesizer recipe whose output is another synthesizer
// recipe's input, or vice versa - chains inside that one machine are not allowed -
// which is fine here: nothing else in the mod feeds it.
if (isEnabled()) {
	const pelletInput = typeOf("enrichedUranium");
	const pelletOutput = typeOf("fuelPellet");

	if (pelletInput === undefined || pelletOutput === undefined) {
		console.log(`[${MOD_ID}] fuel pellet recipe skipped, its elements are missing`);
	} else {
		try {
			api.structures.recipes.register("synthesizer", {
				input: pelletInput,
				outputs: [{ elementType: pelletOutput, chance: 1 }],
			});
			console.log(`[${MOD_ID}] synthesizer recipe registered: enrichedUranium -> fuelPellet`);
		} catch (e) {
			console.error(`[${MOD_ID}] synthesizer recipe failed to register, pellets cannot be pressed:`, e);
		}
	}
}

// =================== ELEMENT TOOLTIPS ===================

// Hovering an element with the grabber lists what it interacts with. The game
// builds that list from `interactions` on the element definition, and mods can
// append to it - so every line below is generated from the recipe tables rather
// than written by hand, and cannot drift away from what the machines actually do.
//
// Kinds used here:
//   structure  - draws the machine's icon under "interacts with"
//   mixesWith  - names the other elements, coloured by their own metaColor
//   custom     - a free line of text; `text` is shown as-is, no translation key
function amounts(pairs) {
	return pairs.map(([id, count]) => `${count} ${label(id)}`).join(" + ");
}

function machineFormula(machine, recipe) {
	return `${machine.short}: ${amounts(Object.entries(recipe.inputs))} → ${amounts(Object.entries(recipe.outputs))}`;
}

function addInteraction(id, interaction) {
	if (typeOf(id) === undefined) return;
	safe(() => api.elements.addInteractionInfo(id, interaction));
}

if (isEnabled()) {
	// Which machines each element belongs to, and who it reacts with.
	const machines = new Map();   // element id -> Set of structure ids
	const partners = new Map();   // element id -> Set of element types
	const lines = new Map();      // element id -> array of description strings

	function note(id, machine, partnerIds, line) {
		if (!machines.has(id)) machines.set(id, new Set());
		if (!partners.has(id)) partners.set(id, new Set());
		if (!lines.has(id)) lines.set(id, []);

		machines.get(id).add(machine);
		for (const partner of partnerIds) {
			const type = typeOf(partner);
			if (partner !== id && type !== undefined) partners.get(id).add(type);
		}
		if (line && !lines.get(id).includes(line)) lines.get(id).push(line);
	}

	for (const machine of MACHINES) {
		for (const recipe of machine.recipes) {
			const line = machineFormula(machine, recipe);
			const inputIds = Object.keys(recipe.inputs);
			// Inputs get the co-reactants as partners; outputs only get the line, so
			// "interacts with" stays a list of things it genuinely meets.
			for (const id of inputIds) note(id, machine.id, inputIds, line);
			for (const id of Object.keys(recipe.outputs)) note(id, machine.id, [], line);
		}
	}

	if (typeOf("fuelPellet") !== undefined) {
		note("fuelPellet", REACTOR, [], `Reactor: 1 ${label("fuelPellet")} → ${PELLET_SECONDS}s of heat`);
		if (typeOf("spentFuel") !== undefined) note("spentFuel", REACTOR, [], `Reactor: burnt ${label("fuelPellet")} comes out as ${label("spentFuel")}`);
		if (typeOf("water") !== undefined) note("water", REACTOR, [], "Reactor: water carries heat away as steam");
	}

	if (typeOf("enrichedUranium") !== undefined && typeOf("fuelPellet") !== undefined) {
		const line = `Synthesizer: 16 ${label("enrichedUranium")} → 16 ${label("fuelPellet")}`;
		note("enrichedUranium", "aurixiteCrystallizer", [], line);
		note("fuelPellet", "aurixiteCrystallizer", [], line);
	}

	for (const recipe of ACTIVE_SMELTER) {
		const line = `Smelter: ${label(recipe.input)} → ${recipe.outputs
			.map((output) => `${label(output.id)} ${Math.round(output.chance * 100)}%`)
			.join(", ")}`;
		note(recipe.input, "smelter", [], line);
		for (const output of recipe.outputs) note(output.id, "smelter", [], line);
	}

	for (const [id, structures] of machines) {
		addInteraction(id, { kind: "structure", structures: [...structures] });

		const partnerTypes = [...(partners.get(id) || [])];
		if (partnerTypes.length > 0) addInteraction(id, { kind: "mixesWith", elements: partnerTypes });

		// Capped: an element in many recipes would otherwise push the rest of the
		// tooltip off the screen.
		for (const line of (lines.get(id) || []).slice(0, 4)) {
			addInteraction(id, { kind: "custom", text: line });
		}
	}
}

// =================== RESEARCH ===================

// `registerNode` throws on a duplicate id, a missing parent or a full grid row, and
// a failed node leaves a working machine with no way to unlock it - so each one is
// guarded separately and complains loudly.
function addTechNode(id, parentId, name, description, cost, unlocks) {
	if (safe(() => api.tech.getDefinitionById(id))) return true;
	if (parentId === undefined || parentId === null) {
		console.error(`[${MOD_ID}] no parent tech for "${id}", skipping the research node`);
		return false;
	}

	safe(() =>
		api.i18n.register("en", {
			[`tech|${id}|name`]: name,
			[`tech|${id}|description`]: description,
		})
	);

	try {
		api.tech.registerNode(
			id,
			{
				nameKey: `tech|${id}|name`,
				descriptionKey: `tech|${id}|description`,
				cost: Math.max(0, cost),
				currencyType: "gold",
				branch: "heat",
				requires: [parentId],
				unlocks,
			},
			{ parentId }
		);
		return true;
	} catch (e) {
		console.error(`[${MOD_ID}] research node "${id}" failed to register, its machine has no way to unlock:`, e);
		return false;
	}
}

const smelterTech = safe(() => sandkit.enums.Tech.Smelter);

const chemistryOk = addTechNode(
	TECH_CHEMISTRY,
	smelterTech,
	"Industrial Chemistry",
	"Unlocks the Chemical Vat, which mixes elements into acid, doped silicon and wafers, and smelting recipes for silicon and sulphur.",
	setting("researchCost", 2000),
	{ structures: [VAT] }
);

// Hangs off chemistry rather than the Smelter: acid is what gets uranium out of
// redsand in the first place, so the order is not optional.
if (chemistryOk) {
	const fuelOk = addTechNode(
		TECH_FUEL,
		TECH_CHEMISTRY,
		"Nuclear Fuel",
		"Unlocks the Centrifuge, which splits Yellowcake into Enriched and Depleted Uranium, and lets the Synthesizer press Enriched Uranium into Fuel Pellets.",
		setting("fuelResearchCost", 4000),
		{ structures: [CENTRIFUGE] }
	);

	if (fuelOk) {
		addTechNode(
			TECH_FISSION,
			TECH_FUEL,
			"Fission Power",
			"Unlocks the Reactor Core, which burns Fuel Pellets, and the Turbine Section that converts its heat into energy. A core with no turbine sections vents steam instead, for ordinary Steam Turbines.",
			setting("fissionResearchCost", 6000),
			{ structures: [REACTOR, TURBINE] }
		);
	}
}

console.log(
	`[${MOD_ID}] ready (enabled=${isEnabled()}, elements=${registeredElements}/${ELEMENTS.length}, ` +
		MACHINES.map((machine) => `${machine.short.toLowerCase()} recipes=${machine.recipes.length}`).join(", ") +
		")"
);
