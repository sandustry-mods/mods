// Sandbox Debug - creative mode panel, main thread entry.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;
const MOD_ID = "uolkx.creative-mode";

// Every game call goes through this. A mod that throws inside a render or a
// frame callback would otherwise take the game's loop down with it.
function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

function toast(message) {
	safe(() => api.ui.toast(message));
}

// =================== ENUMS ===================

const MatterType = safe(() => sandkit.enums.MatterType, {}) || {};
const ComponentId = safe(() => sandkit.enums.ComponentId, {}) || {};

// TypeScript numeric enums carry reverse mappings, so keep only name -> number
// and build our own number -> name from that.
const matterNameByValue = {};
for (const [name, value] of Object.entries(MatterType)) {
	if (typeof value === "number" && !/^\d+$/.test(name)) matterNameByValue[value] = name;
}

// =================== SETTINGS ===================

const ENERGY_TARGET = 1000000;
const ENERGY_REFILL_BELOW = 500000;

const settings = {
	panelOpen: true,
	infiniteEnergy: false,
	flyMode: false,
	speedMultiplier: 1,
	revealFog: false,
	brushEnabled: false,
	brushErase: false,
	brushRadius: 2,
	selectedType: null,
	matterFilter: "all",
	inspector: true,
};

// Master switch, standing in for the enable/disable the game does not have.
function isEnabled() {
	const value = safe(() => api.settings.get("enabled"));
	return typeof value === "boolean" ? value : true;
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

let palette = [];

function buildPalette() {
	const types = safe(() => api.elements.getRegisteredTypes(), []) || [];

	palette = types
		.map((type) => {
			const definition = safe(() => api.elements.getDefinitionByType(type));
			const metaColor = definition && typeof definition.metaColor === "number" ? definition.metaColor : null;
			return {
				type,
				name: safe(() => api.elements.getNameByType(type), null) || `type ${type}`,
				matterType: definition && typeof definition.matterType === "number" ? definition.matterType : null,
				density: definition ? definition.density : null,
				// metaColor is a packed 0xRRGGBB integer, the same value the game
				// tints the element with, so swatches match what lands in the world.
				color: metaColor === null ? "#8a8a8a" : `#${metaColor.toString(16).padStart(6, "0")}`,
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));

	if (settings.selectedType === null && palette.length > 0) settings.selectedType = palette[0].type;
}

function currentElement() {
	return palette.find((item) => item.type === settings.selectedType) || null;
}

// Matter tabs are derived from what the palette actually contains, so mod-added
// matter types show up without this list being hardcoded.
function matterTabs() {
	const present = [...new Set(palette.map((item) => item.matterType).filter((value) => value !== null))].sort((a, b) => a - b);
	return ["all", ...present];
}

function tabLabel(tab) {
	if (tab === "all") return "All";
	return matterNameByValue[tab] || `#${tab}`;
}

function visiblePalette() {
	if (settings.matterFilter === "all") return palette;
	return palette.filter((item) => item.matterType === settings.matterFilter);
}

// =================== WORLD HELPERS ===================

function cellSize() {
	const metrics = safe(() => api.rendering.getGridMetrics());
	return metrics && metrics.cellSize ? metrics.cellSize : 4;
}

function playerCell() {
	const world = safe(() => api.player.getWorldPosition());
	if (!world) return null;
	const size = cellSize();
	return { x: Math.round(world.x / size), y: Math.round(world.y / size) };
}

function readEnergy() {
	// updateEnergy() writes both a shared Atomics slot and the store mirror;
	// the shared slot is authoritative while workers are running.
	const shared = safe(() => sandkit.state.shared.energy[0]);
	if (typeof shared === "number") return shared;
	return safe(() => sandkit.state.store.resources.energy);
}

function readArtifacts() {
	const artifacts = safe(() => sandkit.state.store.resources.artifacts);
	if (artifacts === null || artifacts === undefined) return null;
	if (typeof artifacts === "number") return { available: artifacts, found: artifacts, flat: true };
	return { available: artifacts.available ?? 0, found: artifacts.found ?? 0, flat: false };
}

function refreshResourceUi() {
	safe(() => api.ui.update(ComponentId.Resources));
}

// =================== CONTINUOUS EFFECTS ===================

function enforceEnergy() {
	if (!settings.infiniteEnergy) return;
	const current = readEnergy();
	if (typeof current !== "number") return;
	if (current >= ENERGY_REFILL_BELOW) return;
	safe(() => api.resources.updateEnergy(ENERGY_TARGET - current, { deferUi: true }));
}

let fogCounter = 0;

function enforceFog() {
	if (!settings.revealFog) return;
	// Fog only needs refreshing as the player moves, so throttle hard.
	if (fogCounter++ % 30 !== 0) return;
	const cell = playerCell();
	if (!cell) return;
	safe(() =>
		api.grid.forEachCellInCircle(cell.x, cell.y, 60, (x, y) => {
			safe(() => api.world.revealFogAtCell(x, y));
		}),
	);
}

function applyBrush() {
	if (!settings.brushEnabled) return;
	const cell = safe(() => api.input.getMouseCellPosition());
	if (!cell) return;

	const paintCell = (x, y) => {
		if (settings.brushErase) {
			safe(() => api.elements.removeAtCellWhenIdle(x, y));
			return;
		}
		const element = currentElement();
		if (element) safe(() => api.elements.createAtCellWhenIdle(x, y, element.type));
	};

	if (settings.brushRadius <= 0) return paintCell(cell.x, cell.y);
	safe(() => api.grid.forEachCellInCircle(cell.x, cell.y, settings.brushRadius, paintCell));
}

// =================== ACTIONS ===================

function applyFlyMode() {
	safe(() => api.player.setMovementMode(settings.flyMode ? "hover" : "normal"));
}

function applySpeed() {
	safe(() => api.player.setMovementSpeedMultiplier(settings.speedMultiplier));
}

function grantEnergy(amount) {
	safe(() => api.resources.updateEnergy(amount));
	toast(`+${amount.toLocaleString()} energy`);
}

// Artifacts are the research currency. There is no Sandkit setter for them, so
// this mirrors exactly what the pickup path does: bump available and found,
// then repaint the resource bar.
function grantArtifacts(amount) {
	const resources = safe(() => sandkit.state.store.resources);
	if (!resources) return toast("Resources unavailable");

	if (typeof resources.artifacts === "number") {
		resources.artifacts += amount;
	} else if (resources.artifacts) {
		resources.artifacts.available = (resources.artifacts.available ?? 0) + amount;
		resources.artifacts.found = (resources.artifacts.found ?? 0) + amount;
	} else {
		resources.artifacts = { available: amount, found: amount };
	}

	refreshResourceUi();
	toast(`+${amount} research`);
}

function teleportToCursor() {
	const cell = safe(() => api.input.getMouseCellPosition());
	if (!cell) return toast("No cursor position");
	const size = cellSize();
	safe(() => api.player.setWorldPosition(cell.x * size, cell.y * size));
	toast(`Teleported to ${cell.x}, ${cell.y}`);
}

function unstuck() {
	safe(() => api.player.teleportToGround());
	toast("Teleported to ground");
}

function revealFogHere() {
	const cell = safe(() => api.input.getMouseCellPosition()) || playerCell();
	if (!cell) return;
	safe(() =>
		api.grid.forEachCellInCircle(cell.x, cell.y, 60, (x, y) => {
			safe(() => api.world.revealFogAtCell(x, y));
		}),
	);
	toast("Fog revealed");
}

function dumpToConsole() {
	const cell = safe(() => api.input.getMouseCellPosition());
	console.log(`[${MOD_ID}] dump`, {
		apiVersion: sandkit.apiVersion,
		scene: safe(() => api.scene.getActive()),
		tick: safe(() => api.time.getTick()),
		energy: readEnergy(),
		artifacts: readArtifacts(),
		player: safe(() => api.player.getWorldPosition()),
		playerCell: playerCell(),
		gridMetrics: safe(() => api.rendering.getGridMetrics()),
		mouseCell: cell,
		cellInfo: cell ? safe(() => api.elements.getInfoAtCell(cell.x, cell.y)) : null,
		palette,
		matterNameByValue,
		enums: safe(() => Object.keys(sandkit.enums)),
		componentIds: ComponentId,
		settings,
		apiNamespaces: Object.keys(api).sort(),
		state: sandkit.state,
	});
	toast("Dump written to devtools console");
}

// =================== CELL INSPECTION ===================

function inspectCell() {
	const cell = safe(() => api.input.getMouseCellPosition());
	if (!cell) return null;

	const info = safe(() => api.elements.getInfoAtCell(cell.x, cell.y));

	return {
		cell,
		cellId: safe(() => api.world.getCellIdAtCell(cell.x, cell.y)),
		empty: safe(() => api.world.isCellEmptyAtCell(cell.x, cell.y)),
		elementName: info ? safe(() => api.elements.getNameByType(info.elementType), null) : null,
		info,
		terrain: safe(() => api.terrains.getDataAtCell(cell.x, cell.y)),
		structure: safe(() => api.structures.getAtCell(cell.x, cell.y)),
		velocity: info ? safe(() => api.elements.getVelocityAtCell(cell.x, cell.y)) : null,
	};
}

// =================== STYLES ===================

const COLORS = {
	bg: "rgba(10,13,18,0.94)",
	border: "rgba(120,220,170,0.28)",
	text: "#cfe8dd",
	dim: "#7f9a90",
	accent: "#7fe0a0",
	violet: "#b78bff",
	off: "rgba(255,255,255,0.08)",
};

const styles = {
	root: {
		position: "fixed",
		top: "12px",
		right: "12px",
		zIndex: 2147483647,
		width: "272px",
		maxHeight: "calc(100vh - 24px)",
		overflowY: "auto",
		background: COLORS.bg,
		border: `1px solid ${COLORS.border}`,
		borderRadius: "6px",
		color: COLORS.text,
		font: "11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace",
		pointerEvents: "auto",
		userSelect: "none",
		boxShadow: "0 6px 24px rgba(0,0,0,0.5)",
	},
	header: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		padding: "7px 9px",
		borderBottom: `1px solid ${COLORS.border}`,
		color: COLORS.accent,
		letterSpacing: "0.06em",
		position: "sticky",
		top: 0,
		background: COLORS.bg,
	},
	body: { padding: "8px 9px", display: "flex", flexDirection: "column", gap: "8px" },
	section: { display: "flex", flexDirection: "column", gap: "4px" },
	label: { color: COLORS.dim, fontSize: "10px", textTransform: "uppercase", letterSpacing: "0.07em" },
	row: { display: "flex", gap: "5px" },
	toggle: (on) => ({
		flex: 1,
		padding: "5px 7px",
		background: on ? "rgba(127,224,160,0.18)" : COLORS.off,
		border: `1px solid ${on ? COLORS.accent : "transparent"}`,
		borderRadius: "4px",
		color: on ? COLORS.accent : COLORS.text,
		cursor: "pointer",
		font: "inherit",
		textAlign: "left",
	}),
	button: {
		flex: 1,
		padding: "5px 7px",
		background: COLORS.off,
		border: "1px solid transparent",
		borderRadius: "4px",
		color: COLORS.text,
		cursor: "pointer",
		font: "inherit",
	},
	tab: (on) => ({
		padding: "3px 7px",
		background: on ? "rgba(127,224,160,0.18)" : COLORS.off,
		border: `1px solid ${on ? COLORS.accent : "transparent"}`,
		borderRadius: "3px",
		color: on ? COLORS.accent : COLORS.dim,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
	}),
	grid: {
		display: "grid",
		gridTemplateColumns: "repeat(2, 1fr)",
		gap: "3px",
		maxHeight: "184px",
		overflowY: "auto",
		paddingRight: "2px",
	},
	item: (on) => ({
		display: "flex",
		alignItems: "center",
		gap: "5px",
		padding: "3px 5px",
		background: on ? "rgba(127,224,160,0.18)" : COLORS.off,
		border: `1px solid ${on ? COLORS.accent : "transparent"}`,
		borderRadius: "3px",
		color: on ? COLORS.accent : COLORS.text,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
		textAlign: "left",
		overflow: "hidden",
	}),
	swatch: (color) => ({
		width: "11px",
		height: "11px",
		flexShrink: 0,
		background: color,
		borderRadius: "2px",
		border: "1px solid rgba(0,0,0,0.55)",
		boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.14)",
	}),
	itemName: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
	violetButton: {
		flex: 1,
		padding: "5px 7px",
		background: "rgba(183,139,255,0.14)",
		border: `1px solid rgba(183,139,255,0.4)`,
		borderRadius: "4px",
		color: COLORS.violet,
		cursor: "pointer",
		font: "inherit",
	},
	readout: { color: COLORS.dim, whiteSpace: "pre", fontSize: "10px", lineHeight: 1.5 },
	close: { background: "none", border: "none", color: COLORS.dim, cursor: "pointer", font: "inherit" },
};

// =================== PANEL ===================

function Toggle({ on, label, onClick }) {
	return h("button", { style: styles.toggle(on), onClick }, `${on ? "◉" : "○"} ${label}`);
}

function CreativePanel() {
	const [, bump] = React.useState(0);

	// The panel mirrors live game numbers, so it repaints on a timer rather than
	// subscribing to every individual source.
	React.useEffect(() => {
		const id = setInterval(() => bump((v) => v + 1), 100);
		return () => clearInterval(id);
	}, []);

	if (!isEnabled() || !inGame() || !settings.panelOpen) return null;

	const update = (fn) => {
		fn();
		bump((v) => v + 1);
	};

	const element = currentElement();
	const energy = readEnergy();
	const artifacts = readArtifacts();
	const inspected = settings.inspector ? inspectCell() : null;
	const shown = visiblePalette();

	const readoutLines = [`tick ${safe(() => api.time.getTick()) ?? "?"}   energy ${typeof energy === "number" ? Math.round(energy).toLocaleString() : "?"}`];

	if (inspected) {
		const { cell, info, terrain, structure, velocity, cellId, empty } = inspected;
		readoutLines.push(`cell ${cell.x}, ${cell.y}   id ${cellId ?? "?"}   ${empty ? "empty" : "filled"}`);
		if (info) {
			readoutLines.push(`element ${inspected.elementName || "?"} (${info.elementType})`);
			if (velocity) readoutLines.push(`vel ${velocity.x.toFixed(2)}, ${velocity.y.toFixed(2)}`);
		}
		if (terrain) readoutLines.push(`terrain ${terrain.cellType}   hp ${terrain.hp}`);
		if (structure) readoutLines.push(`structure ${structure.type ?? structure.structureType ?? "?"}`);
	}

	return h(
		"div",
		{
			style: styles.root,
			// Clicks must not fall through to the world behind the panel.
			onMouseDown: (e) => e.stopPropagation(),
			onMouseUp: (e) => e.stopPropagation(),
			onClick: (e) => e.stopPropagation(),
			onWheel: (e) => e.stopPropagation(),
		},
		h("div", { style: styles.header }, h("span", null, "CREATIVE"), h("button", { style: styles.close, onClick: () => update(() => (settings.panelOpen = false)) }, "×")),
		h(
			"div",
			{ style: styles.body },

			h(
				"div",
				{ style: styles.section },
				h("div", { style: styles.label }, "Cheats"),
				h(Toggle, { on: settings.infiniteEnergy, label: "Infinite energy", onClick: () => update(() => (settings.infiniteEnergy = !settings.infiniteEnergy)) }),
				h(Toggle, {
					on: settings.flyMode,
					label: "Fly (hover)",
					onClick: () =>
						update(() => {
							settings.flyMode = !settings.flyMode;
							applyFlyMode();
						}),
				}),
				h(Toggle, { on: settings.revealFog, label: "Auto-reveal fog", onClick: () => update(() => (settings.revealFog = !settings.revealFog)) }),
			),

			h(
				"div",
				{ style: styles.section },
				h("div", { style: styles.label }, artifacts ? `Research  ${artifacts.available} available / ${artifacts.found} found` : "Research"),
				h(
					"div",
					{ style: styles.row },
					...[1, 5, 25].map((amount) => h("button", { key: amount, style: styles.violetButton, onClick: () => update(() => grantArtifacts(amount)) }, `+${amount} ◆`)),
				),
			),

			h(
				"div",
				{ style: styles.section },
				h("div", { style: styles.label }, `Move speed  ${settings.speedMultiplier}x`),
				h(
					"div",
					{ style: styles.row },
					...[1, 2, 5, 10].map((value) =>
						h(
							"button",
							{
								key: value,
								style: settings.speedMultiplier === value ? styles.toggle(true) : styles.button,
								onClick: () =>
									update(() => {
										settings.speedMultiplier = value;
										applySpeed();
									}),
							},
							`${value}x`,
						),
					),
				),
			),

			h(
				"div",
				{ style: styles.section },
				h("div", { style: styles.label }, `Elements  ${shown.length}`),
				h(
					"div",
					{ style: { ...styles.row, flexWrap: "wrap" } },
					...matterTabs().map((tab) =>
						h("button", { key: String(tab), style: styles.tab(settings.matterFilter === tab), onClick: () => update(() => (settings.matterFilter = tab)) }, tabLabel(tab)),
					),
				),
				h(
					"div",
					{ style: styles.grid },
					...shown.map((item) =>
						h(
							"button",
							{
								key: item.type,
								style: styles.item(settings.selectedType === item.type),
								title: `${item.name}  type ${item.type}${item.density !== null ? `  density ${item.density}` : ""}`,
								onClick: () => update(() => (settings.selectedType = item.type)),
							},
							h("span", { style: styles.swatch(item.color) }),
							h("span", { style: styles.itemName }, item.name),
						),
					),
				),
			),

			h(
				"div",
				{ style: styles.section },
				h("div", { style: styles.label }, `Brush  ${element ? element.name : "none"}`),
				h(
					"div",
					{ style: styles.row },
					h(Toggle, {
						on: settings.brushEnabled && !settings.brushErase,
						label: "Paint",
						onClick: () =>
							update(() => {
								settings.brushErase = false;
								settings.brushEnabled = !(settings.brushEnabled && !settings.brushErase);
							}),
					}),
					h(Toggle, {
						on: settings.brushEnabled && settings.brushErase,
						label: "Erase",
						onClick: () =>
							update(() => {
								settings.brushErase = true;
								settings.brushEnabled = !(settings.brushEnabled && settings.brushErase);
							}),
					}),
				),
				h(
					"div",
					{ style: styles.row },
					h("button", { style: styles.button, onClick: () => update(() => (settings.brushRadius = Math.max(0, settings.brushRadius - 1))) }, "−"),
					h("div", { style: { ...styles.button, textAlign: "center", cursor: "default" } }, `r ${settings.brushRadius}`),
					h("button", { style: styles.button, onClick: () => update(() => (settings.brushRadius = Math.min(64, settings.brushRadius + 1))) }, "+"),
				),
			),

			h(
				"div",
				{ style: styles.section },
				h("div", { style: styles.label }, "Actions"),
				h(
					"div",
					{ style: styles.row },
					h("button", { style: styles.button, onClick: () => grantEnergy(100000) }, "+100k ⚡"),
					h("button", { style: styles.button, onClick: revealFogHere }, "Reveal"),
				),
				h(
					"div",
					{ style: styles.row },
					h("button", { style: styles.button, onClick: teleportToCursor }, "TP cursor"),
					h("button", { style: styles.button, onClick: unstuck }, "Unstuck"),
				),
				h(
					"div",
					{ style: styles.row },
					h(Toggle, { on: settings.inspector, label: "Inspector", onClick: () => update(() => (settings.inspector = !settings.inspector)) }),
					h("button", { style: styles.button, onClick: dumpToConsole }, "Dump"),
				),
			),

			h("div", { style: styles.readout }, readoutLines.join("\n")),
		),
	);
}

// =================== LOOP ===================

function frame() {
	if (isEnabled() && inGame()) {
		enforceEnergy();
		enforceFog();
		applyBrush();
	}
	requestAnimationFrame(frame);
}

// =================== HOTKEYS ===================

// Alt-prefixed so nothing collides with the game's own bindings.
function onKeyDown(event) {
	if (!isEnabled() || !event.altKey) return;

	switch (event.code) {
		case "KeyC":
			settings.panelOpen = !settings.panelOpen;
			break;
		case "KeyE":
			settings.infiniteEnergy = !settings.infiniteEnergy;
			toast(`Infinite energy ${settings.infiniteEnergy ? "on" : "off"}`);
			break;
		case "KeyB":
			settings.brushEnabled = !settings.brushEnabled;
			break;
		case "KeyR":
			grantArtifacts(1);
			break;
		case "KeyT":
			teleportToCursor();
			break;
		case "KeyP":
			dumpToConsole();
			break;
		default:
			return;
	}

	event.preventDefault();
	event.stopPropagation();
}

// =================== SETUP ===================

buildPalette();

const disposePanel = safe(() => api.ui.inject("creative-panel", CreativePanel));

if (!disposePanel) {
	console.warn(`[${MOD_ID}] api.ui.inject failed - panel unavailable`);
	toast("Creative panel failed to mount, see console");
}

window.addEventListener("keydown", onKeyDown, true);
requestAnimationFrame(frame);

console.log(`[${MOD_ID}] loaded, ${palette.length} elements, matter types:`, matterNameByValue);
toast("Creative panel ready - alt+C to toggle");
