// Flow Meter - throughput readout for transport machinery.
//
// Estimate, not measurement, and deliberately so: nothing subscribes to
// element:moved. A true count would need a handler per element type, and the
// simulation only emits that event when such a handler exists - so measuring one
// belt would make the whole world pay. Instead the meter samples the cells the
// machine actually carries cargo in and combines fill with the machine's rated
// speed. A few hundred array reads per refresh.
//
// What that costs in accuracy is stated in the tooltip rather than hidden.

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;
const MOD_ID = "uolkx.flow-meter";
const POS_KEY = "panelPosition";

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

// =================== RATED SPEEDS ===================

const TICKS_PER_SECOND = 60;

// The belt speed is a game config value, so read it rather than freeze a copy -
// a rebalance patch would otherwise silently make every number here wrong.
const SPEED_CONVEYOR = (() => {
	const value = safe(() => api.gameConfig.get("conveyorDefaultSpeed"));
	return typeof value === "number" && value > 0 ? value : 0.05;
})();

// Filters and shakers are a literal 0.005 in the simulation - a tenth of a belt -
// with no config entry behind them.
const SPEED_FILTER = 0.005;

// The clearing frame is the odd one out: it is registered as a conveyor type with
// the ordinary belt velocity, but its transport pass is driven by a trigger on a
// 666 ms interval running both directions, and it carries at most one cell per
// pass (maxTransportDistance: 1). So its rate comes from that cadence, not from a
// per-tick velocity - which is what the game means by "works like a slow
// conveyor". One cell per interval:
const CLEARING_FRAME_INTERVAL_MS = 666;
const SPEED_CLEARING_FRAME_CPS = 1000 / CLEARING_FRAME_INTERVAL_MS;

// How far along the machine to look, and how deep. The run is traced from the
// hovered cell, so these are limits rather than a fixed window.
const MAX_RUN = 40;
const SAMPLE_DEPTH = 4;

// =================== ENUM NAME LOOKUP ===================

// Conveyors live in CellType (terrain), while filters, shakers, launchers and
// pipes are StructureType. Both are matched by name rather than by number,
// because the numeric ids differ between the two enums and could shift.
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

// Where a machine keeps what it is carrying. Belts and shakers carry on top;
// pipes carry liquid within their own footprint. Sampling the wrong region is
// how a working pipe reads as empty.
const CARGO_ABOVE = "above";
const CARGO_INSIDE = "inside";

function classify(name) {
	if (!name) return null;
	const lower = name.toLowerCase();

	let kind = null;
	// Clearing frame before conveyor: it is a conveyor type internally, but it
	// behaves differently enough that matching it as one would be wrong.
	if (lower.includes("clearingframe")) kind = "clearing frame";
	else if (lower.includes("conveyor")) kind = "conveyor";
	else if (lower.includes("burnerbelt")) kind = "burner belt";
	else if (lower.includes("filter")) kind = "filter";
	else if (lower.includes("shaker")) kind = "shaker";
	else if (lower.includes("launcher")) kind = "launcher";
	else if (lower.includes("pipe")) kind = "pipe";
	// The two ends of a pipe run: the pump draws liquid in, the vent releases it.
	else if (lower.includes("pump")) kind = "pump";
	else if (lower.includes("liquidvent") || lower.includes("vent")) kind = "liquid vent";
	if (!kind) return null;

	let direction = 0;
	if (lower.includes("left")) direction = -1;
	else if (lower.includes("right")) direction = 1;
	else if (lower.includes("up")) direction = 2; // vertical

	// Mk2 belts run on the same per-tick velocity as Mk1 - the game speeds them
	// up by dispatching their transport pass more often, which is not a number
	// this mod can read. So a Mk2 rating is known to be a floor, not a value.
	const mark = /mk\s*(\d)/i.exec(lower)?.[1] ?? null;

	// Two ways a machine's rate is known: a per-tick velocity, or a transport
	// cadence. Cadence wins where both could be stated, because that is the one
	// that actually limits the machine.
	let speed = null;
	let cellsPerSecond = null;
	if (kind === "conveyor" || kind === "burner belt") speed = SPEED_CONVEYOR;
	else if (kind === "filter" || kind === "shaker") speed = SPEED_FILTER;
	else if (kind === "clearing frame") cellsPerSecond = SPEED_CLEARING_FRAME_CPS;

	// The clearing frame carries within its own footprint - transportHeight is
	// the full four rows of the frame, which is what "moves elements inside"
	// means - so it samples like a pipe rather than like a belt.
	const cargo =
		kind === "pipe" || kind === "pump" || kind === "liquid vent" || kind === "clearing frame"
			? CARGO_INSIDE
			: CARGO_ABOVE;
	const vertical = kind === "launcher";

	return { name, kind, direction, speed, cellsPerSecond, mark, cargo, vertical };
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
		if (found) {
			// The game already walks the pipe network when one is built or cut, and
			// records on each pump the vents it ends up feeding. Reading that back is
			// free, and "this pump feeds nothing" is the most common plumbing mistake
			// there is.
			const vents = safe(() => structure.data?.connectedVents);
			return {
				...found,
				source: "structure",
				raw: type,
				connectedVents: Array.isArray(vents) ? vents.length : null,
			};
		}
	}

	return null;
}

// =================== RUN TRACING ===================

// Walk outward from the hovered cell while the same kind of machine continues.
// The old fixed window sampled a rectangle whether or not a belt was under it,
// so a short belt was diluted by the empty air on either side of it.
function traceRun(cell, target) {
	const axis = target.vertical ? "y" : "x";
	let low = 0;
	let high = 0;

	for (let step = 1; step <= MAX_RUN; step++) {
		const probe = axis === "x" ? { x: cell.x - step, y: cell.y } : { x: cell.x, y: cell.y - step };
		const found = detectAt(probe);
		if (!found || found.kind !== target.kind) break;
		low = -step;
	}
	for (let step = 1; step <= MAX_RUN; step++) {
		const probe = axis === "x" ? { x: cell.x + step, y: cell.y } : { x: cell.x, y: cell.y + step };
		const found = detectAt(probe);
		if (!found || found.kind !== target.kind) break;
		high = step;
	}

	return { axis, low, high, length: high - low + 1 };
}

// Tracing walks up to 80 cells and asks about each one, which is wasted work
// eight times a second on a belt that has not moved - and a pinned panel looks
// at the same cell forever. Cache it briefly: long enough to skip the repeats,
// short enough that extending a belt while watching still shows up.
const RUN_CACHE_MS = 1000;
const runCache = { key: null, at: 0, value: null };

function tracedRun(cell, target) {
	const key = `${cell.x},${cell.y},${target.kind}`;
	const now = Date.now();
	if (runCache.key === key && now - runCache.at < RUN_CACHE_MS) return runCache.value;

	const value = traceRun(cell, target);
	runCache.key = key;
	runCache.at = now;
	runCache.value = value;
	return value;
}

// =================== SAMPLING ===================

function readRegion(cell, target, run, region) {
	const counts = new Map();
	let occupied = 0;
	let scanned = 0;

	// A vertical run is a single column: the material travels through the
	// launchers themselves, so there is no second dimension to sample.
	const depthLimit = run.axis === "y" ? 1 : SAMPLE_DEPTH;

	for (let offset = run.low; offset <= run.high; offset++) {
		for (let depth = 0; depth < depthLimit; depth++) {
			let x;
			let y;
			if (run.axis === "x") {
				x = cell.x + offset;
				// "above" starts one cell up; "inside" starts on the machine itself.
				y = region === CARGO_ABOVE ? cell.y - 1 - depth : cell.y + depth;
			} else {
				x = cell.x;
				y = cell.y + offset;
			}

			scanned++;
			const type = safe(() => api.elements.getTypeAtCell(x, y));
			if (type === null || type === undefined) continue;
			occupied++;
			counts.set(type, (counts.get(type) || 0) + 1);
		}
	}

	return { counts, occupied, scanned };
}

function sample(cell, target, run) {
	// Try where this machine is supposed to carry things, and fall back to the
	// other region if that comes up empty. Which one produced the reading is
	// shown in the tooltip - guessing silently would be worse than saying so.
	let region = target.cargo;
	let raw = readRegion(cell, target, run, region);

	if (raw.occupied === 0) {
		const other = region === CARGO_ABOVE ? CARGO_INSIDE : CARGO_ABOVE;
		const fallback = readRegion(cell, target, run, other);
		if (fallback.occupied > 0) {
			region = other;
			raw = fallback;
		}
	}

	const breakdown = [...raw.counts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 3)
		.map(([type, count]) => ({
			type,
			count,
			share: count / Math.max(1, raw.occupied),
			name: safe(() => api.elements.getNameByType(type), null) || `type ${type}`,
		}));

	return {
		region,
		occupied: raw.occupied,
		scanned: raw.scanned,
		fill: raw.scanned === 0 ? 0 : raw.occupied / raw.scanned,
		// Mean elements standing in one slice across the run.
		perSlice: raw.occupied / Math.max(1, run.length),
		breakdown,
	};
}

// Cells per second, however this machine's rate happens to be defined.
function ratedCellsPerSecond(target) {
	if (target.cellsPerSecond !== null) return target.cellsPerSecond;
	if (target.speed !== null) return target.speed * TICKS_PER_SECOND;
	return null;
}

function estimateFlow(measurement, target) {
	const cps = ratedCellsPerSecond(target);
	if (cps === null) return null;
	// Each slice advances `cps` cells per second, so the count crossing a fixed
	// section per second is perSlice * cps.
	return measurement.perSlice * cps;
}

// =================== STATE ===================

const state = {
	enabled: true,
	mouseX: 0,
	mouseY: 0,
	hasMouse: false,
	// A pinned reading keeps measuring one machine while you look elsewhere.
	pinned: null,
	pos: { x: null, y: null },
	drag: { active: false, offsetX: 0, offsetY: 0 },
};

let repaint = null;

(function loadPosition() {
	const raw = safe(() => api.storage.local.get(POS_KEY));
	if (!raw) return;
	const parsed = safe(() => (typeof raw === "string" ? JSON.parse(raw) : raw));
	if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
		state.pos.x = parsed.x;
		state.pos.y = parsed.y;
	}
})();

function isEnabled() {
	const value = safe(() => api.settings.get("enabled"));
	return (typeof value === "boolean" ? value : true) && state.enabled;
}

// Injected UI lives in an overlay slot that sits above every screen including
// the main menu, and stays mounted after leaving a world.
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

function clampToViewport() {
	if (state.pos.x === null) return;
	// Keep a strip on screen so the panel can always be grabbed again.
	const margin = 40;
	state.pos.x = Math.min(Math.max(state.pos.x, -160), window.innerWidth - margin);
	state.pos.y = Math.min(Math.max(state.pos.y, 0), window.innerHeight - margin);
}

window.addEventListener(
	"mousemove",
	(event) => {
		state.mouseX = event.clientX;
		state.mouseY = event.clientY;
		state.hasMouse = true;
		if (!state.drag.active) return;
		state.pos.x = event.clientX - state.drag.offsetX;
		state.pos.y = event.clientY - state.drag.offsetY;
		clampToViewport();
		if (repaint) repaint((v) => v + 1);
	},
	true,
);

window.addEventListener(
	"mouseup",
	() => {
		if (!state.drag.active) return;
		state.drag.active = false;
		safe(() => api.storage.local.set(POS_KEY, JSON.stringify({ x: state.pos.x, y: state.pos.y })));
	},
	true,
);

window.addEventListener("resize", () => {
	clampToViewport();
	if (repaint) repaint((v) => v + 1);
});

window.addEventListener(
	"keydown",
	(event) => {
		if (!event.altKey) return;

		if (event.code === "KeyM") {
			state.enabled = !state.enabled;
			safe(() => api.ui.toast(`Flow meter ${state.enabled ? "on" : "off"}`));
		} else if (event.code === "KeyP") {
			if (state.pinned) {
				state.pinned = null;
				safe(() => api.ui.toast("Flow meter unpinned"));
			} else {
				const cell = safe(() => api.input.getMouseCellPosition());
				const target = cell ? detectAt(cell) : null;
				if (!target) {
					safe(() => api.ui.toast("Nothing to pin - hover a belt, pipe or launcher first"));
					return;
				}
				state.pinned = { x: cell.x, y: cell.y };
				// First pin starts where the cursor is, then it is draggable.
				if (state.pos.x === null) {
					state.pos.x = Math.min(state.mouseX + 18, window.innerWidth - 230);
					state.pos.y = Math.min(state.mouseY + 18, window.innerHeight - 200);
				}
				safe(() => api.ui.toast(`Pinned ${target.kind} at ${cell.x}, ${cell.y} - drag to move`));
			}
			if (repaint) repaint((v) => v + 1);
		} else {
			return;
		}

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

function row(label, value, color) {
	return h(
		"div",
		{ style: { display: "flex", justifyContent: "space-between", gap: "8px" } },
		h("span", { style: { color: COLORS.dim } }, label),
		h("span", { style: color ? { color } : null }, value),
	);
}

function FlowTooltip() {
	const [, bump] = React.useState(0);
	repaint = bump;

	React.useEffect(() => {
		const id = setInterval(() => bump((v) => v + 1), 125);
		return () => clearInterval(id);
	}, []);

	if (!isEnabled() || !inGame()) return null;

	const pinned = state.pinned;
	if (!pinned && !state.hasMouse) return null;

	const cell = pinned ? { x: pinned.x, y: pinned.y } : safe(() => api.input.getMouseCellPosition());
	if (!cell) return null;

	const target = detectAt(cell);
	if (!target) {
		if (!pinned) return null;
		// A pinned machine that was demolished should say so rather than vanish.
		return h(
			"div",
			{ style: panelStyle(true), onMouseDown: (e) => startDrag(e) },
			h("div", { style: { color: COLORS.warn } }, "PINNED TARGET GONE"),
			h("div", { style: { color: COLORS.dim, fontSize: "10px" } }, `nothing at ${pinned.x}, ${pinned.y}`),
			h("div", { style: { color: COLORS.dim, fontSize: "9px", marginTop: "5px" } }, "alt+P to unpin"),
		);
	}

	const run = tracedRun(cell, target);
	const measurement = sample(cell, target, run);
	const flow = estimateFlow(measurement, target);
	const cellsPerSecond = ratedCellsPerSecond(target);

	// A Mk2 belt moves faster than its per-tick velocity suggests, by a factor
	// this mod cannot read, so its number is a floor and is labelled as one.
	const isMk2 = target.mark === "2";

	const title = target.mark ? `${target.kind} mk${target.mark}` : target.kind;
	const arrow = target.vertical ? "▲" : target.direction === -1 ? "◀" : target.direction === 1 ? "▶" : "•";

	return h(
		"div",
		{
			style: panelStyle(!!pinned),
			onMouseDown: pinned ? (event) => startDrag(event) : undefined,
		},
		h(
			"div",
			{ style: { display: "flex", justifyContent: "space-between", alignItems: "baseline" } },
			h("span", { style: { color: COLORS.accent, letterSpacing: "0.05em" } }, `${arrow} ${title.toUpperCase()}`),
			pinned ? h("span", { style: { color: COLORS.dim, fontSize: "9px" } }, "PINNED") : null,
		),
		h("div", { style: { color: COLORS.dim, fontSize: "10px", marginBottom: "5px" } }, target.name),

		cellsPerSecond === null
			? h(
					"div",
					{ style: { color: COLORS.warn, fontSize: "10px" } },
					target.vertical ? "launch impulse, not a belt speed" : "no rated speed known",
				)
			: row("speed", `${cellsPerSecond.toFixed(2)} cells/s`),

		row("run", `${run.length} cells`),

		// Only pumps carry this, and only once the network has been walked.
		target.connectedVents === null
			? null
			: row(
					"feeds",
					target.connectedVents === 1 ? "1 vent" : `${target.connectedVents} vents`,
					target.connectedVents === 0 ? COLORS.warn : null,
				),
		row("load", `${(measurement.fill * 100).toFixed(0)}%`),
		h("div", { style: { background: "rgba(255,255,255,0.09)", borderRadius: "2px", marginTop: "2px", marginBottom: "5px" } }, h("div", { style: barStyle(measurement.fill, COLORS.accent) })),

		flow === null
			? null
			: row("throughput", isMk2 ? `≥ ${flow.toFixed(1)} items/s` : `≈ ${flow.toFixed(1)} items/s`, isMk2 ? COLORS.warn : null),

		h(
			"div",
			{ style: { color: COLORS.dim, fontSize: "10px" } },
			`${measurement.occupied}/${measurement.scanned} sampled ${measurement.region === CARGO_INSIDE ? "inside" : "above"}`,
		),

		measurement.breakdown.length === 0
			? h("div", { style: { color: COLORS.dim, fontSize: "10px", marginTop: "4px" } }, "nothing moving")
			: h(
					"div",
					{ style: { marginTop: "5px" } },
					...measurement.breakdown.map((item) =>
						h(
							"div",
							{ key: item.type, style: { display: "flex", justifyContent: "space-between", fontSize: "10px" } },
							h("span", null, item.name),
							h("span", { style: { color: COLORS.dim } }, `${(item.share * 100).toFixed(0)}%`),
						),
					),
				),

		isMk2
			? h("div", { style: { color: COLORS.warn, fontSize: "9px", marginTop: "5px" } }, "mk2 runs faster than its rating - floor only")
			: null,
		h(
			"div",
			{ style: { color: COLORS.dim, fontSize: "9px", marginTop: isMk2 ? "1px" : "5px" } },
			pinned ? "drag to move · alt+P to unpin" : "estimate from fill x rated speed · alt+P to pin",
		),
	);
}

function panelStyle(pinned) {
	const left = pinned && state.pos.x !== null ? state.pos.x : Math.min(state.mouseX + 18, window.innerWidth - 230);
	const top = pinned && state.pos.y !== null ? state.pos.y : Math.min(state.mouseY + 18, window.innerHeight - 200);
	return {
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
		// A pinned panel has to accept the mouse so it can be dragged; a tooltip
		// following the cursor must never eat clicks meant for the world.
		pointerEvents: pinned ? "auto" : "none",
		cursor: pinned ? "move" : "default",
		userSelect: "none",
		boxShadow: "0 4px 18px rgba(0,0,0,0.55)",
	};
}

function startDrag(event) {
	const rect = event.currentTarget.getBoundingClientRect();
	state.drag.offsetX = event.clientX - rect.left;
	state.drag.offsetY = event.clientY - rect.top;
	state.drag.active = true;
	event.preventDefault();
	event.stopPropagation();
}

// =================== SETUP ===================

const disposeTooltip = safe(() => api.ui.inject("flow-meter-tooltip", FlowTooltip));

if (!disposeTooltip) {
	console.error(`[${MOD_ID}] api.ui.inject failed - tooltip unavailable`);
}

console.log(
	`[${MOD_ID}] loaded. belt speed ${SPEED_CONVEYOR} cells/tick, cell types: ${Object.keys(cellTypeNames).length}, structure types: ${Object.keys(structureTypeNames).length}`,
);
safe(() => api.ui.toast("Flow meter ready - hover a belt, alt+P to pin, alt+M to toggle"));
