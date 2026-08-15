// Flow Meter - throughput readout for transport machinery.
//
// Cheap mode only: nothing subscribes to element:moved. The meter samples a
// window of cells above the belt and combines fill with the machine's rated
// speed. That is an estimate, but it costs a few hundred array reads per
// refresh instead of a callback on every element movement in the world.

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;
const MOD_ID = "uolkx.flow-meter";

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

// =================== RATED SPEEDS ===================

// Pulled from the simulation bundle: conveyorDefaultSpeed is 0.05, and the
// filter/shaker transport step is 0.005 - a tenth of a belt.
const TICKS_PER_SECOND = 60;
const SPEED_CONVEYOR = 0.05;
const SPEED_FILTER = 0.005;

// Sampling window: how far along the belt to look, and how many rows above it.
const SAMPLE_LENGTH = 24;
const SAMPLE_HEIGHT = 4;

// =================== ENUM NAME LOOKUP ===================

// Conveyors live in CellType (terrain), while filters and shakers are
// StructureType. Both are matched by name rather than by number, because the
// numeric ids differ between the two enums and could shift between patches.
function reverseEnum(source) {
	const out = {};
	if (!source) return out;
	for (const [name, value] of Object.entries(source)) {
		if (typeof value === "number" && !/^\d+$/.test(name)) out[value] = name;
	}
	return out;
}

const cellTypeNames = reverseEnum(safe(() => sandkit.enums.CellType));
const structureTypeNames = reverseEnum(safe(() => sandkit.enums.StructureType));

function classify(name) {
	if (!name) return null;
	const lower = name.toLowerCase();

	let kind = null;
	if (lower.includes("conveyor")) kind = "conveyor";
	else if (lower.includes("filter")) kind = "filter";
	else if (lower.includes("shaker")) kind = "shaker";
	else if (lower.includes("launcher")) kind = "launcher";
	else if (lower.includes("pump")) kind = "pump";
	if (!kind) return null;

	let direction = 0;
	if (lower.includes("left")) direction = -1;
	else if (lower.includes("right")) direction = 1;

	let speed = null;
	if (kind === "conveyor") speed = SPEED_CONVEYOR;
	else if (kind === "filter" || kind === "shaker") speed = SPEED_FILTER;

	return { name, kind, direction, speed, mark: /mk\s*(\d)/i.exec(lower)?.[1] ?? null };
}

// =================== TARGET DETECTION ===================

function detectAt(cell) {
	// Terrain first: belts are cell types, not structures.
	const terrain = safe(() => api.terrains.getDataAtCell(cell.x, cell.y));
	if (terrain && typeof terrain.cellType === "number") {
		const found = classify(cellTypeNames[terrain.cellType]);
		if (found) return { ...found, source: "terrain", raw: terrain.cellType };
	}

	const structure = safe(() => api.structures.getAtCell(cell.x, cell.y));
	if (structure) {
		const type = structure.type ?? structure.structureType;
		const name = typeof type === "number" ? structureTypeNames[type] : type;
		const found = classify(typeof name === "string" ? name : null);
		if (found) return { ...found, source: "structure", raw: type };
	}

	return null;
}

// =================== SAMPLING ===================

// Walks a window above the machine and reports how much of it is occupied and
// by what. Cost is SAMPLE_LENGTH * SAMPLE_HEIGHT reads, a few hundred per call.
function sample(cell) {
	const half = Math.floor(SAMPLE_LENGTH / 2);
	const counts = new Map();
	let occupied = 0;
	let scanned = 0;

	for (let dx = -half; dx < SAMPLE_LENGTH - half; dx++) {
		for (let dy = 1; dy <= SAMPLE_HEIGHT; dy++) {
			const x = cell.x + dx;
			const y = cell.y - dy;
			scanned++;

			const type = safe(() => api.elements.getTypeAtCell(x, y));
			if (type === null || type === undefined) continue;

			occupied++;
			counts.set(type, (counts.get(type) || 0) + 1);
		}
	}

	const breakdown = [...counts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 3)
		.map(([type, count]) => ({
			type,
			count,
			share: count / Math.max(1, occupied),
			name: safe(() => api.elements.getNameByType(type), null) || `type ${type}`,
		}));

	return {
		occupied,
		scanned,
		fill: scanned === 0 ? 0 : occupied / scanned,
		// Mean number of elements standing in one vertical slice of the belt.
		perColumn: occupied / SAMPLE_LENGTH,
		breakdown,
	};
}

function estimateFlow(measurement, speed) {
	if (speed === null) return null;
	// Each column of material advances `speed` cells per tick, so the count
	// crossing a fixed section per second is perColumn * speed * ticks.
	return measurement.perColumn * speed * TICKS_PER_SECOND;
}

// =================== STATE ===================

const state = {
	// Alt+M toggles this for the session; the setting below is the persistent
	// master switch, standing in for the enable/disable the game does not have.
	enabled: true,
	mouseX: 0,
	mouseY: 0,
	hasMouse: false,
};

function isEnabled() {
	const value = safe(() => api.settings.get("enabled"));
	return (typeof value === "boolean" ? value : true) && state.enabled;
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

window.addEventListener(
	"mousemove",
	(event) => {
		state.mouseX = event.clientX;
		state.mouseY = event.clientY;
		state.hasMouse = true;
	},
	true,
);

window.addEventListener(
	"keydown",
	(event) => {
		if (!event.altKey || event.code !== "KeyM") return;
		state.enabled = !state.enabled;
		safe(() => api.ui.toast(`Flow meter ${state.enabled ? "on" : "off"}`));
		event.preventDefault();
		event.stopPropagation();
	},
	true,
);

// =================== TOOLTIP ===================

const COLORS = {
	bg: "rgba(10,13,18,0.94)",
	border: "rgba(140,190,255,0.32)",
	text: "#d5e4f2",
	dim: "#8ba3ba",
	accent: "#8cc4ff",
	warn: "#ffc46b",
};

function barStyle(fraction, color) {
	return {
		height: "4px",
		width: `${Math.min(100, Math.max(0, fraction * 100)).toFixed(1)}%`,
		background: color,
		borderRadius: "2px",
		transition: "width 120ms linear",
	};
}

function FlowTooltip() {
	const [, bump] = React.useState(0);

	React.useEffect(() => {
		const id = setInterval(() => bump((v) => v + 1), 125);
		return () => clearInterval(id);
	}, []);

	if (!isEnabled() || !inGame() || !state.hasMouse) return null;

	const cell = safe(() => api.input.getMouseCellPosition());
	if (!cell) return null;

	const target = detectAt(cell);
	if (!target) return null;

	const measurement = sample(cell);
	const flow = estimateFlow(measurement, target.speed);
	const cellsPerSecond = target.speed === null ? null : target.speed * TICKS_PER_SECOND;

	const title = target.mark ? `${target.kind} mk${target.mark}` : target.kind;
	const arrow = target.direction === -1 ? "◀" : target.direction === 1 ? "▶" : "•";

	// Keep the tooltip clear of the cursor and inside the viewport.
	const left = Math.min(state.mouseX + 18, window.innerWidth - 230);
	const top = Math.min(state.mouseY + 18, window.innerHeight - 170);

	return h(
		"div",
		{
			style: {
				position: "fixed",
				left: `${left}px`,
				top: `${top}px`,
				zIndex: 2147483646,
				width: "208px",
				padding: "8px 10px",
				background: COLORS.bg,
				border: `1px solid ${COLORS.border}`,
				borderRadius: "5px",
				color: COLORS.text,
				font: "11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace",
				pointerEvents: "none",
				userSelect: "none",
				boxShadow: "0 4px 18px rgba(0,0,0,0.55)",
			},
		},
		h("div", { style: { color: COLORS.accent, letterSpacing: "0.05em" } }, `${arrow} ${title.toUpperCase()}`),
		h("div", { style: { color: COLORS.dim, fontSize: "10px", marginBottom: "5px" } }, target.name),

		cellsPerSecond === null
			? h("div", { style: { color: COLORS.warn, fontSize: "10px" } }, "no rated speed known")
			: h("div", null, `speed  ${cellsPerSecond.toFixed(2)} cells/s`),

		h("div", { style: { marginTop: "4px" } }, `load   ${(measurement.fill * 100).toFixed(0)}%`),
		h("div", { style: { background: "rgba(255,255,255,0.09)", borderRadius: "2px", marginTop: "2px", marginBottom: "5px" } }, h("div", { style: barStyle(measurement.fill, COLORS.accent) })),

		flow === null ? null : h("div", null, `≈ ${flow.toFixed(1)} items/s`),
		h("div", { style: { color: COLORS.dim, fontSize: "10px" } }, `${measurement.occupied}/${measurement.scanned} cells sampled`),

		measurement.breakdown.length === 0
			? h("div", { style: { color: COLORS.dim, fontSize: "10px", marginTop: "4px" } }, "belt is empty")
			: h(
					"div",
					{ style: { marginTop: "5px" } },
					...measurement.breakdown.map((item) =>
						h("div", { key: item.type, style: { display: "flex", justifyContent: "space-between", fontSize: "10px" } }, h("span", null, item.name), h("span", { style: { color: COLORS.dim } }, `${(item.share * 100).toFixed(0)}%`)),
					),
				),

		h("div", { style: { color: COLORS.dim, fontSize: "9px", marginTop: "5px" } }, "estimate from fill x rated speed"),
	);
}

// =================== SETUP ===================

const disposeTooltip = safe(() => api.ui.inject("flow-meter-tooltip", FlowTooltip));

if (!disposeTooltip) {
	console.warn(`[${MOD_ID}] api.ui.inject failed - tooltip unavailable`);
}

console.log(`[${MOD_ID}] loaded. cell types: ${Object.keys(cellTypeNames).length}, structure types: ${Object.keys(structureTypeNames).length}`);
safe(() => api.ui.toast("Flow meter ready - hover a conveyor, alt+M to toggle"));
