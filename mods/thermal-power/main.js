// Electric Thermal Buffers - run the vanilla Thermal Buffer on grid power, in
// either direction: heat or cold.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.
//
// Three engine facts this whole mod leans on, all verified in the shipped
// bundle rather than guessed:
//
// 1. Cold IS negative temperature. The relay keeps one signed number in
//    `data.temperature`; lava pushes it up, freezing ice pushes it down, and
//    every machine that wants cold asks for a negative amount. So an electric
//    chiller is nothing more than paying energy to move that number below zero -
//    the vanilla condenser and friends drink from it with no patching at all.
//
// 2. Clicking a standing machine is reachable through the hook whitelist:
//    `hooks.intercept("action:intercept")` fires with {action, cellX, cellY} on
//    every click-start and its cancel() swallows the click. The game's own
//    switches and levers open exactly this way, and the guards below (demolisher,
//    marquee) are copied from that dispatcher verbatim.
//
// 3. `structures.registerPlacementConfig` is the vanilla Filter's own mechanism:
//    select the structure in the build hotbar, the game renders the fields above
//    the hotbar, and the chosen values are merged into `structure.data` of every
//    block placed. The registry is keyed by String(activeStructureType), and for
//    a vanilla structure that is the NUMERIC id - which is why the registration
//    below resolves the number instead of passing "thermalRelay".

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;
const MOD_ID = "uolkx.thermal-power";

const STRUCTURE = "thermalRelay";
const STRUCT_SIZE = 4;

// data.powerMode values. "electric" is the v0.1 value and is read as "heat" so
// buffers configured with the old shift+click keep working.
const MODE_THERMAL = "thermal";
const MODE_HEAT = "heat";
const MODE_COOL = "cool";

// The game's own signal-wire colours: orange for heat, cyan for cold. Reusing
// them keeps the mod looking like it belongs.
const COLOR_HEAT = [1, 0.62, 0.1, 1];
const COLOR_COOL = [0, 0.8, 1, 1];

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

// =================== PER-BUFFER STATE ===================

function modeOf(structure) {
	const mode = structure?.data?.powerMode;
	if (mode === MODE_HEAT || mode === "electric") return MODE_HEAT;
	if (mode === MODE_COOL) return MODE_COOL;
	return MODE_THERMAL;
}

// Magnitude of the setpoint; the sign comes from the mode. Stored per buffer by
// the placement config or the click panel, with the mod setting as fallback.
function targetOf(structure) {
	const value = structure?.data?.powerTarget;
	const magnitude = typeof value === "number" && Number.isFinite(value) ? value : Number(value);
	const fallback = Math.max(0, setting("defaultTarget", 600));
	const t = Number.isFinite(magnitude) && magnitude >= 0 ? magnitude : fallback;
	return Math.min(2000, t);
}

function signedTarget(structure) {
	const t = targetOf(structure);
	return modeOf(structure) === MODE_COOL ? -t : t;
}

function temperatureOf(structure) {
	const t = structure?.data?.temperature;
	return typeof t === "number" && Number.isFinite(t) ? t : 0;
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

// =================== PLACEMENT CONFIG ===================

// The Filter-style hotbar panel: select the Thermal Buffer to build and choose
// mode + setpoint before placing, so a whole row goes down pre-configured.
//
// The engine's registry is a Map keyed by String(session.building.
// activeStructureType). A vanilla structure's active type is its numeric enum
// value, so the config has to be registered under that number-as-string; the
// plain string id is registered too, which is what a future build that switches
// to string ids would look up. Field values land in structure.data under the
// field ids - the same `powerMode` / `powerTarget` the rest of the mod reads.
if (isEnabled()) {
	safe(() =>
		api.i18n.register("en", {
			"thermalPower|placement|mode": "Power",
			"thermalPower|placement|thermal": "Thermal",
			"thermalPower|placement|heat": "⚡ Heat",
			"thermalPower|placement|cool": "❄ Cold",
			"thermalPower|placement|target": "Target °",
		}),
	);

	const FIELDS = [
		{
			id: "powerMode",
			type: "choice",
			labelKey: "thermalPower|placement|mode",
			default: MODE_THERMAL,
			options: [
				{ value: MODE_THERMAL, labelKey: "thermalPower|placement|thermal" },
				{ value: MODE_HEAT, labelKey: "thermalPower|placement|heat" },
				{ value: MODE_COOL, labelKey: "thermalPower|placement|cool" },
			],
		},
		{
			id: "powerTarget",
			type: "integer",
			labelKey: "thermalPower|placement|target",
			min: 0,
			max: 2000,
			default: 600,
		},
	];

	const numericType = safe(() => api.structures.getTypeFromId(STRUCTURE));
	const keys = [STRUCTURE];
	if (typeof numericType === "number") keys.unshift(String(numericType));

	let registered = 0;
	for (const structureId of keys) {
		try {
			api.structures.registerPlacementConfig({ structureId, fields: FIELDS });
			registered++;
		} catch (e) {
			console.error(`[${MOD_ID}] placement config for "${structureId}" failed:`, e);
		}
	}
	if (registered === 0) console.error(`[${MOD_ID}] no placement config registered - hotbar presets unavailable`);
	else console.log(`[${MOD_ID}] placement config registered (${keys.join(", ")})`);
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

// =================== ELECTRIC TICK ===================

// Driven by our own interval rather than api.structures.addProcessor: the game
// already registers periodic processing for thermalRelay, and a second
// registration for the same structure throws.
let lastReport = 0;

// Per-buffer power state, keyed by position. Feeds the highlight colours and
// the click panel's status line.
const bufferState = new Map();
// Degrees actually delivered last tick, for the panel's live draw readout.
const lastDelivered = new Map();

function key(structure) {
	return `${structure.x},${structure.y}`;
}

function heatTick() {
	if (!isEnabled()) {
		if (bufferState.size > 0) bufferState.clear();
		return;
	}

	const costPerDegree = Math.max(0.01, setting("energyPerHeat", 2));
	const rate = Math.max(0, setting("heatPerSecond", 60));
	const verbose = setting("debugLog", false) && performance.now() - lastReport > 5000;
	if (verbose) lastReport = performance.now();

	let total = 0;
	let electric = 0;
	let wired = 0;
	let active = 0;

	safe(() =>
		api.structures.forEachOfType(STRUCTURE, (structure) => {
			total++;
			const mode = modeOf(structure);
			if (mode === MODE_THERMAL) {
				bufferState.delete(key(structure));
				lastDelivered.delete(key(structure));
				return;
			}
			electric++;

			if (!isConnected(structure)) {
				bufferState.set(key(structure), "unwired");
				lastDelivered.delete(key(structure));
				return;
			}
			wired++;

			if (rate <= 0) return;

			const temperature = temperatureOf(structure);
			const target = signedTarget(structure);

			// Only ever push TOWARD the setpoint, never past it and never against
			// the vanilla flow: lava heating a heat-mode buffer above target just
			// means free degrees and no power drawn. Same for over-chilled ice.
			const shortfall = mode === MODE_HEAT ? target - temperature : temperature - target;
			if (shortfall <= 0) {
				bufferState.set(key(structure), "attarget");
				lastDelivered.delete(key(structure));
				return;
			}

			const degreesWanted = Math.min(rate, shortfall);
			const taken = safe(() => api.energy.consume(degreesWanted * costPerDegree), 0) || 0;
			if (taken <= 0) {
				bufferState.set(key(structure), "nopower");
				lastDelivered.delete(key(structure));
				return;
			}

			const degrees = taken / costPerDegree;
			const next = mode === MODE_HEAT ? temperature + degrees : temperature - degrees;
			safe(() => api.structures.setData(structure, { temperature: next }));
			bufferState.set(key(structure), mode);
			lastDelivered.set(key(structure), degrees);
			active++;

			// The same one-second pulse the vanilla consumption path raises, in the
			// mode's colour - droppable decoration, never evicting a real light.
			if (setting("showEffects", true)) {
				safe(() =>
					api.effects.createLightAtWorld(4 * (structure.x + 2), 4 * (structure.y + 2), {
						brightness: 1.6,
						durationMs: 900,
						size: 24,
						color: mode === MODE_HEAT ? COLOR_HEAT : COLOR_COOL,
						decay: "linear",
						priority: -1,
						noopIfFull: true,
					}),
				);
			}
		}),
	);

	if (verbose) {
		console.log(`[${MOD_ID}] tick`, { total, electric, wired, active });
	}
}

setInterval(heatTick, 1000);

// =================== CLICK -> PANEL ===================

// The panel targets a cell, not a structure reference: references go stale the
// moment the simulation replaces the object, so every read re-fetches. `hover`
// is true while the pointer is over the panel DOM: the click hook lives in the
// game's input chain and knows nothing about our overlay, so without this flag
// a click on a panel button would also count as a world click underneath it.
const panel = { open: false, x: 0, y: 0, hover: false };

function panelStructure() {
	if (!panel.open) return null;
	const structure = safe(() => api.structures.getAtCell(panel.x, panel.y));
	if (!structure || !safe(() => api.structures.isType(structure, STRUCTURE), false)) return null;
	return structure;
}

function openPanel(structure) {
	panel.open = true;
	panel.x = structure.x;
	panel.y = structure.y;
	if (repaint) repaint((v) => v + 1);
}

function closePanel() {
	if (!panel.open) return;
	panel.open = false;
	// The panel unmounts, so its onMouseLeave never fires - clear by hand or the
	// next click through the spot it occupied would be swallowed.
	panel.hover = false;
	if (repaint) repaint((v) => v + 1);
}

// The guards are copied from the game's own interactable dispatcher (the one
// that opens switches and levers): never steal a click from the demolisher or
// a marquee selection. Deliberately NOT skipped while a build tool is active -
// vanilla does not either, and a click landing on an existing structure could
// not have placed anything there anyway.
function shouldHandleClick() {
	if (!isEnabled() || !inGame()) return false;
	if (panel.hover) return false;
	const construction = safe(() => sandkit.state.session.construction);
	if (construction && (construction.demolisherActive || construction.marqueeActive)) return false;
	if (safe(() => sandkit.state.session.action.customData?.marqueeSelected)) return false;
	return true;
}

function handleWorldClick(cellX, cellY) {
	if (!shouldHandleClick()) return false;

	const structure = safe(() => api.structures.getAtCell(cellX, cellY));
	if (structure && safe(() => api.structures.isType(structure, STRUCTURE), false)) {
		openPanel(structure);
		return true; // swallow the click
	}
	// A world click anywhere else closes the panel but stays with the game.
	closePanel();
	return false;
}

// hooks.intercept is the first-class route: it sits in the game's own input
// chain and its cancel() is respected everywhere. Registration cannot be
// undone, so it happens once and the callback checks `enabled` itself.
let clickHookOk = false;
try {
	api.hooks.intercept("action:intercept", (payload, ctx) => {
		if (!payload || typeof payload.cellX !== "number") return;
		if (handleWorldClick(payload.cellX, payload.cellY) && ctx && typeof ctx.cancel === "function") ctx.cancel();
	});
	clickHookOk = true;
} catch (e) {
	console.error(`[${MOD_ID}] action:intercept hook failed, falling back to shift+click:`, e);
}

// Fallback for a build where the hook id is gone: the v0.1 shift+click. Also
// kept as a power-user shortcut when the hook works, since shift+click never
// collides with anything else.
window.addEventListener(
	"mousedown",
	(event) => {
		if (event.button !== 0) return;
		// With the hook active this listener only serves shift+click; without it,
		// it is the whole click path.
		if (clickHookOk && !event.shiftKey) return;
		if (!shouldHandleClick()) return;
		const cell = safe(() => api.input.getMouseCellPosition());
		if (!cell) return;
		const structure = safe(() => api.structures.getAtCell(cell.x, cell.y));
		if (!structure || !safe(() => api.structures.isType(structure, STRUCTURE), false)) return;
		event.preventDefault();
		event.stopPropagation();
		openPanel(structure);
	},
	true,
);

window.addEventListener(
	"keydown",
	(event) => {
		if (event.code !== "Escape" || !panel.open) return;
		closePanel();
		event.preventDefault();
		event.stopPropagation();
	},
	true,
);

// =================== PANEL UI ===================

let repaint = null;

const UI = {
	bg: "rgba(10,13,18,0.95)",
	border: "rgba(150,170,200,0.35)",
	text: "#dde5ee",
	dim: "#8ba3ba",
	heat: "#ff9f1a",
	cool: "#00ccff",
	good: "#7fe0a0",
	warn: "#ffc46b",
	bad: "#ff8f8f",
};

const panelStyles = {
	root: (left, top) => ({
		position: "fixed",
		left: `${left}px`,
		top: `${top}px`,
		zIndex: 2147483646,
		width: "232px",
		background: UI.bg,
		border: `1px solid ${UI.border}`,
		borderRadius: "6px",
		color: UI.text,
		font: "11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace",
		pointerEvents: "auto",
		userSelect: "none",
		boxShadow: "0 8px 30px rgba(0,0,0,0.6)",
	}),
	header: {
		display: "flex",
		justifyContent: "space-between",
		alignItems: "center",
		padding: "7px 10px",
		borderBottom: `1px solid ${UI.border}`,
		letterSpacing: "0.05em",
	},
	body: { padding: "8px 10px 10px", display: "flex", flexDirection: "column", gap: "7px" },
	label: { color: UI.dim, fontSize: "9px", textTransform: "uppercase", letterSpacing: "0.07em" },
	row: { display: "flex", gap: "4px" },
	mode: (on, color) => ({
		flex: 1,
		padding: "4px 2px",
		background: on ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.05)",
		border: `1px solid ${on ? color : "transparent"}`,
		borderRadius: "4px",
		color: on ? color : UI.dim,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
		textAlign: "center",
	}),
	step: {
		width: "34px",
		padding: "3px 0",
		background: "rgba(255,255,255,0.07)",
		border: "1px solid transparent",
		borderRadius: "4px",
		color: UI.text,
		cursor: "pointer",
		font: "inherit",
	},
	preset: (on) => ({
		flex: 1,
		padding: "2px 0",
		background: on ? "rgba(140,196,255,0.16)" : "rgba(255,255,255,0.05)",
		border: `1px solid ${on ? UI.border : "transparent"}`,
		borderRadius: "3px",
		color: on ? UI.text : UI.dim,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
	}),
	barTrack: {
		position: "relative",
		height: "8px",
		background: "rgba(255,255,255,0.08)",
		borderRadius: "4px",
		overflow: "hidden",
	},
	close: { background: "none", border: "none", color: UI.dim, cursor: "pointer", font: "inherit", fontSize: "13px" },
};

function setBufferData(structure, data) {
	safe(() => api.structures.setData(structure, data));
	if (repaint) repaint((v) => v + 1);
}

function statusLine(structure) {
	const mode = modeOf(structure);
	if (mode === MODE_THERMAL) return { text: "vanilla mode — lava and ice only", color: UI.dim };

	const state = bufferState.get(key(structure));
	const cost = Math.max(0.01, setting("energyPerHeat", 2));
	const delivered = lastDelivered.get(key(structure)) || 0;

	if (state === "unwired") return { text: "not wired to a grid", color: UI.bad };
	if (state === "nopower") return { text: "wired — grid has nothing to give", color: UI.warn };
	if (state === "attarget") return { text: "holding at target", color: UI.good };
	if (state === MODE_HEAT || state === MODE_COOL)
		return { text: `drawing ${Math.round(delivered * cost)}/s (${Math.round(delivered)}°/s)`, color: state === MODE_HEAT ? UI.heat : UI.cool };
	return { text: "waiting for the next tick…", color: UI.dim };
}

// Temperature bar: zero in the middle, heat grows right in orange, cold grows
// left in cyan. The scale stretches to whatever is larger - current value or
// target - so the target marker always stays on screen.
function TemperatureBar({ temperature, target }) {
	const scale = Math.max(Math.abs(temperature), Math.abs(target), 600);
	const half = 50;
	const valuePct = (Math.max(-scale, Math.min(scale, temperature)) / scale) * half;
	const targetPct = (Math.max(-scale, Math.min(scale, target)) / scale) * half;

	return h(
		"div",
		{ style: panelStyles.barTrack },
		h("div", {
			style: {
				position: "absolute",
				top: 0,
				bottom: 0,
				left: valuePct >= 0 ? "50%" : `${50 + valuePct}%`,
				width: `${Math.abs(valuePct)}%`,
				background: temperature >= 0 ? UI.heat : UI.cool,
				opacity: 0.85,
			},
		}),
		h("div", { style: { position: "absolute", top: 0, bottom: 0, left: "50%", width: "1px", background: "rgba(255,255,255,0.4)" } }),
		h("div", {
			style: {
				position: "absolute",
				top: "-2px",
				bottom: "-2px",
				left: `calc(${50 + targetPct}% - 1px)`,
				width: "2px",
				background: UI.text,
				opacity: 0.9,
			},
		}),
	);
}

const TARGET_PRESETS = [200, 600, 1200];

function BufferPanel() {
	const [, bump] = React.useState(0);

	React.useEffect(() => {
		repaint = bump;
		const id = setInterval(() => bump((v) => v + 1), 150);
		return () => {
			clearInterval(id);
			repaint = null;
		};
	}, []);

	if (!isEnabled() || !inGame() || !panel.open) return null;

	const structure = panelStructure();
	if (!structure) {
		// Demolished (or the world changed under us) - close instead of showing a
		// panel for nothing.
		panel.open = false;
		return null;
	}

	// Anchored beside the structure and following the camera; clamped so it can
	// never leave the screen.
	const anchor = safe(() => api.rendering.getDrawPositionAtCell(structure.x + STRUCT_SIZE, structure.y));
	const left = Math.max(8, Math.min(anchor ? anchor.x + 10 : window.innerWidth / 2, window.innerWidth - 244));
	const top = Math.max(8, Math.min(anchor ? anchor.y - 8 : window.innerHeight / 2, window.innerHeight - 220));

	const mode = modeOf(structure);
	const target = targetOf(structure);
	const temperature = temperatureOf(structure);
	const status = statusLine(structure);
	const electric = mode !== MODE_THERMAL;

	const setTarget = (value) => setBufferData(structure, { powerTarget: Math.max(0, Math.min(2000, Math.round(value))) });

	return h(
		"div",
		{
			style: panelStyles.root(left, top),
			onMouseDown: (e) => e.stopPropagation(),
			onMouseUp: (e) => e.stopPropagation(),
			onClick: (e) => e.stopPropagation(),
			onWheel: (e) => e.stopPropagation(),
			onMouseEnter: () => (panel.hover = true),
			onMouseLeave: () => (panel.hover = false),
		},
		h(
			"div",
			{ style: panelStyles.header },
			h("span", { style: { color: electric ? (mode === MODE_HEAT ? UI.heat : UI.cool) : UI.dim } }, "THERMAL BUFFER"),
			h("button", { style: panelStyles.close, onClick: closePanel }, "×"),
		),
		h(
			"div",
			{ style: panelStyles.body },

			h("div", { style: panelStyles.label }, "Power source"),
			h(
				"div",
				{ style: panelStyles.row },
				h("button", { style: panelStyles.mode(mode === MODE_THERMAL, UI.text), onClick: () => setBufferData(structure, { powerMode: MODE_THERMAL }) }, "Thermal"),
				h("button", { style: panelStyles.mode(mode === MODE_HEAT, UI.heat), onClick: () => setBufferData(structure, { powerMode: MODE_HEAT }) }, "⚡ Heat"),
				h("button", { style: panelStyles.mode(mode === MODE_COOL, UI.cool), onClick: () => setBufferData(structure, { powerMode: MODE_COOL }) }, "❄ Cold"),
			),

			electric
				? h(
						"div",
						{ style: { display: "flex", flexDirection: "column", gap: "4px" } },
						h("div", { style: panelStyles.label }, `Target  ${mode === MODE_COOL ? "−" : "+"}${target}°`),
						h(
							"div",
							{ style: panelStyles.row },
							h("button", { style: panelStyles.step, onClick: () => setTarget(target - 100) }, "−100"),
							...TARGET_PRESETS.map((preset) =>
								h("button", { key: preset, style: panelStyles.preset(target === preset), onClick: () => setTarget(preset) }, String(preset)),
							),
							h("button", { style: panelStyles.step, onClick: () => setTarget(target + 100) }, "+100"),
						),
					)
				: null,

			h("div", { style: panelStyles.label }, `Temperature  ${Math.round(temperature)}°`),
			h(TemperatureBar, { temperature, target: electric ? signedTarget(structure) : 0 }),

			h("div", { style: { color: status.color, fontSize: "10px" } }, status.text),
			h("div", { style: { color: UI.dim, fontSize: "9px" } }, electric ? "esc or click elsewhere to close" : "vanilla behaviour — the mod is hands-off"),
		),
	);
}

const disposePanel = safe(() => api.ui.inject("thermal-power-panel", BufferPanel));
if (!disposePanel) console.warn(`[${MOD_ID}] api.ui.inject failed - panel unavailable`);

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
			if (modeOf(structure) === MODE_THERMAL) return;
			// State comes from the electric tick so the colour reflects what
			// actually happened, not a second guess at connectivity.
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
				// Orange: heating. Cyan: chilling. Green: at target. Amber: wired
				// but the grid has nothing to give. Red: not connected to anything.
				if (buffer.state === MODE_HEAT) ctx.strokeStyle = "rgba(255, 159, 26, 0.85)";
				else if (buffer.state === MODE_COOL) ctx.strokeStyle = "rgba(0, 204, 255, 0.85)";
				else if (buffer.state === "attarget") ctx.strokeStyle = "rgba(127, 224, 160, 0.85)";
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
				"This mod stores a power mode and target on Thermal Buffers inside your save file.",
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

console.log(`[${MOD_ID}] loaded (click hook: ${clickHookOk ? "active" : "shift+click fallback"})`);
safe(() => api.ui.toast("Electric thermal buffers ready - click a buffer to configure"));
