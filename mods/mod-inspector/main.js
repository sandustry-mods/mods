// Mod Inspector - shows what loaded, what failed, and why.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;
const MOD_ID = "uolkx.mod-inspector";

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

function setting(name, fallback) {
	const value = safe(() => api.settings.get(name));
	return typeof value === "boolean" ? value : fallback;
}

function isEnabled() {
	return setting("enabled", true);
}

// The panel is deliberately menu-only: in a world it would sit on top of the
// HUD for information you rarely need mid-game. Scene: MainMenu=1, Intro=2,
// Deploy=3, Game=4.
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


const state = {
	open: false,
	autoOpened: false,
};

// =================== DRAGGING ===================

const POS_KEY = "uolkx.mod-inspector:pos";

// null position means "centred". Once dragged, an explicit position is used and
// remembered across sessions.
const pos = { x: null, y: null };
const drag = { active: false, offsetX: 0, offsetY: 0 };

// Set by the panel so a drag can repaint immediately instead of waiting for the
// next refresh tick.
let repaint = null;

(function loadPosition() {
	const raw = safe(() => api.storage.local.get(POS_KEY));
	if (!raw) return;
	const parsed = safe(() => (typeof raw === "string" ? JSON.parse(raw) : raw));
	if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
		pos.x = parsed.x;
		pos.y = parsed.y;
	}
})();

function clampToViewport() {
	if (pos.x === null) return;
	// Keep a strip of the panel on screen so it can always be grabbed again.
	const margin = 40;
	pos.x = Math.min(Math.max(pos.x, -200), window.innerWidth - margin);
	pos.y = Math.min(Math.max(pos.y, 0), window.innerHeight - margin);
}

function startDrag(event, element) {
	const rect = element.getBoundingClientRect();
	drag.offsetX = event.clientX - rect.left;
	drag.offsetY = event.clientY - rect.top;
	drag.active = true;
	event.preventDefault();
	event.stopPropagation();
}

window.addEventListener(
	"mousemove",
	(event) => {
		if (!drag.active) return;
		pos.x = event.clientX - drag.offsetX;
		pos.y = event.clientY - drag.offsetY;
		clampToViewport();
		if (repaint) repaint((v) => v + 1);
	},
	true,
);

window.addEventListener(
	"mouseup",
	() => {
		if (!drag.active) return;
		drag.active = false;
		safe(() => api.storage.local.set(POS_KEY, JSON.stringify({ x: pos.x, y: pos.y })));
	},
	true,
);

window.addEventListener("resize", () => {
	clampToViewport();
	if (repaint) repaint((v) => v + 1);
});

// =================== REPORT ===================

// The game builds this during executeExternalMainMods and leaves it on the
// session. It is the same report the loader used, not a reconstruction.
function report() {
	const external = safe(() => sandkit.state.session.externalMods);
	if (!external) return null;

	const ordered = Array.isArray(external.orderedMods) ? external.orderedMods : [];
	const statuses = Array.isArray(external.statuses) ? external.statuses : [];
	const diagnostics = Array.isArray(external.diagnostics) ? external.diagnostics : [];
	const missing = Array.isArray(external.missingSavedMods) ? external.missingSavedMods : [];

	const statusById = new Map();
	for (const entry of statuses) statusById.set(entry.id, entry);

	const mods = ordered.map((record, index) => {
		const manifest = record?.manifest || {};
		const status = statusById.get(manifest.id) || {};
		return {
			order: index,
			id: manifest.id || "?",
			name: manifest.name || manifest.id || "?",
			version: manifest.version || "?",
			author: manifest.author || null,
			hasSettings: !!manifest.configSchema && Object.keys(manifest.configSchema).length > 0,
			// The shared convention: a boolean "enabled" field means the mod can be
			// switched off from its own settings.
			supportsToggle: !!manifest.configSchema?.enabled,
			dependencies: Array.isArray(manifest.dependencies) ? manifest.dependencies : [],
			status: status.status || "unknown",
			error: status.error || null,
			// Where the mod came from - useful when a local copy shadows a
			// subscribed one with the same id.
			source: (() => {
				const workshop = record?.workshop;
				if (!workshop) return null;
				if (workshop.itemId) return `workshop ${workshop.itemId}`;
				const via = Array.isArray(workshop.discoveredVia) ? workshop.discoveredVia.join(", ") : null;
				return via || null;
			})(),
		};
	});

	return { mods, diagnostics, missing };
}

function countFailures(data) {
	if (!data) return 0;
	return data.mods.filter((mod) => mod.status === "failed" || mod.status === "blocked").length + data.missing.length;
}

// =================== TYPE ID DRIFT ===================

// Element and matter type numbers are handed out as `max(existing) + 1` at
// registration time - nothing lets a mod pin its own number. So if a mod adds or
// removes a type between versions, every number after it shifts, while the save
// still holds the old ones. Nothing in the game warns about this, so we snapshot
// the mapping into the save and compare on later loads.
const TYPE_MAP_KEY = "typeMap";

function currentTypeMap() {
	const mods = safe(() => sandkit.state.sandkit.mods);
	if (!mods) return null;

	const read = (registry, field) => {
		const out = {};
		for (const [id, definition] of Object.entries(registry || {})) {
			const value = definition?.[field];
			if (typeof value === "number") out[id] = value;
		}
		return out;
	};

	return { elements: read(mods.elements, "elementType"), matters: read(mods.matters, "matterType") };
}

function savedTypeMap() {
	const saved = safe(() => api.storage.get(MOD_ID, TYPE_MAP_KEY));
	if (!saved || typeof saved !== "object") return null;
	return saved;
}

function compareTypeMaps(current, saved) {
	if (!current || !saved) return [];

	const drift = [];
	for (const kind of ["elements", "matters"]) {
		for (const [id, was] of Object.entries(saved[kind] || {})) {
			const now = current[kind]?.[id];
			if (now === undefined) drift.push({ kind, id, was, now: null });
			else if (now !== was) drift.push({ kind, id, was, now });
		}
	}
	return drift;
}

let typeState = { current: null, drift: [], firstRun: false };

function refreshTypeState() {
	const current = currentTypeMap();
	if (!current) return;

	const saved = savedTypeMap();
	const drift = compareTypeMaps(current, saved);

	typeState = { current, drift, firstRun: !saved };

	// Never overwrite the snapshot while it disagrees - that record is the only
	// evidence the ids moved. Otherwise keep it current so newly added types are
	// tracked from now on.
	if (drift.length === 0) safe(() => api.storage.set(MOD_ID, TYPE_MAP_KEY, current));
}

function countModdedTypes(map) {
	if (!map) return 0;
	return Object.keys(map.elements).length + Object.keys(map.matters).length;
}

// =================== TEXT REPORT ===================

// Plain text so it can go straight into a bug report. api.ui.prompt with
// allowCopy is the game's own dialog, so no clipboard permissions involved.
function buildTextReport(data) {
	const lines = [];
	const loaded = data.mods.filter((mod) => mod.status === "loaded").length;

	lines.push(`Sandustry mod report - ${loaded}/${data.mods.length} loaded`);
	lines.push("");

	for (const mod of data.mods) {
		lines.push(`${mod.order + 1}. [${mod.status}] ${mod.name} ${mod.version} (${mod.id})`);
		if (mod.author) lines.push(`   author: ${mod.author}`);
		if (mod.source) lines.push(`   source: ${mod.source}`);
		if (mod.dependencies.length > 0) lines.push(`   depends on: ${mod.dependencies.join(", ")}`);
		if (mod.error) lines.push(`   error: ${mod.error}`);
	}

	if (data.missing.length > 0) {
		lines.push("");
		lines.push("Used by this save but not installed:");
		for (const id of data.missing) lines.push(`   ${id}`);
	}

	if (data.diagnostics.length > 0) {
		lines.push("");
		lines.push("Diagnostics:");
		for (const entry of data.diagnostics) lines.push(`   [${entry.code}] ${entry.modId || "-"}: ${entry.message}`);
	}

	if (typeState.drift.length > 0) {
		lines.push("");
		lines.push("TYPE ID DRIFT - this save may read the wrong elements:");
		for (const entry of typeState.drift) {
			lines.push(`   ${entry.kind}/${entry.id}: was ${entry.was}, now ${entry.now === null ? "missing" : entry.now}`);
		}
	}

	if (typeState.current) {
		const total = countModdedTypes(typeState.current);
		if (total > 0) {
			lines.push("");
			lines.push("Registered type ids (includes the game's own content):");
			for (const [id, value] of Object.entries(typeState.current.elements)) lines.push(`   element ${id} = ${value}`);
			for (const [id, value] of Object.entries(typeState.current.matters)) lines.push(`   matter ${id} = ${value}`);
		}
	}

	return lines.join("\n");
}

async function copyReport(data) {
	const text = buildTextReport(data);
	await safe(() => api.ui.prompt("Copy this report", text, undefined, "Mod report", true));
}

// =================== STYLES ===================

const COLORS = {
	bg: "rgba(10,13,18,0.95)",
	border: "rgba(150,170,200,0.3)",
	text: "#dde5ee",
	dim: "#8ba3ba",
	loaded: "#7fe0a0",
	failed: "#ff8f8f",
	blocked: "#ffc46b",
	accent: "#8cc4ff",
};

const styles = {
	// Position is applied dynamically: centred until the panel gets dragged.
	root: {
		position: "fixed",
		zIndex: 2147483646,
		width: "min(520px, calc(100vw - 40px))",
		maxHeight: "calc(100vh - 80px)",
		display: "flex",
		flexDirection: "column",
		background: COLORS.bg,
		border: `1px solid ${COLORS.border}`,
		borderRadius: "6px",
		color: COLORS.text,
		font: "11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace",
		pointerEvents: "auto",
		userSelect: "none",
		boxShadow: "0 10px 40px rgba(0,0,0,0.6)",
	},
	header: {
		display: "flex",
		justifyContent: "space-between",
		alignItems: "center",
		padding: "9px 12px",
		borderBottom: `1px solid ${COLORS.border}`,
		color: COLORS.accent,
		letterSpacing: "0.06em",
		cursor: "move",
	},
	body: { padding: "8px 12px 12px", overflowY: "auto" },
	mod: { padding: "7px 0", borderBottom: "1px solid rgba(255,255,255,0.06)" },
	modTop: { display: "flex", justifyContent: "space-between", gap: "10px" },
	meta: { color: COLORS.dim, fontSize: "10px" },
	error: { color: COLORS.failed, fontSize: "10px", marginTop: "3px", whiteSpace: "pre-wrap" },
	badge: (color) => ({ color, fontSize: "10px", whiteSpace: "nowrap" }),
	section: { marginTop: "10px", paddingTop: "8px", borderTop: `1px solid ${COLORS.border}` },
	close: { background: "none", border: "none", color: COLORS.dim, cursor: "pointer", font: "inherit", fontSize: "14px" },
	button: {
		padding: "4px 9px",
		background: "rgba(255,255,255,0.08)",
		border: `1px solid ${COLORS.border}`,
		borderRadius: "4px",
		color: COLORS.text,
		cursor: "pointer",
		font: "inherit",
	},
};

function statusColor(status) {
	if (status === "loaded") return COLORS.loaded;
	if (status === "failed") return COLORS.failed;
	if (status === "blocked") return COLORS.blocked;
	return COLORS.dim;
}

// =================== PANEL ===================

// Centred until dragged, then pinned wherever the player left it.
function rootStyle() {
	if (pos.x === null) return { ...styles.root, top: "50%", left: "50%", transform: "translate(-50%, -50%)" };
	return { ...styles.root, top: `${pos.y}px`, left: `${pos.x}px` };
}

function headerProps(title, onClose) {
	return h(
		"div",
		{
			style: styles.header,
			onMouseDown: (event) => startDrag(event, event.currentTarget.parentElement),
			title: "Drag to move",
		},
		h("span", null, title),
		h("button", { style: styles.close, onMouseDown: (e) => e.stopPropagation(), onClick: onClose }, "×"),
	);
}

function InspectorPanel() {
	const [, bump] = React.useState(0);

	React.useEffect(() => {
		repaint = bump;
		const id = setInterval(() => bump((v) => v + 1), 500);
		return () => {
			clearInterval(id);
			repaint = null;
		};
	}, []);

	if (!isEnabled() || inGame() || !state.open) return null;

	const data = report();
	if (!data) {
		return h(
			"div",
			{ style: rootStyle() },
			headerProps("MOD INSPECTOR", () => (state.open = false)),
			h("div", { style: styles.body }, "No mod report available. Load a world first."),
		);
	}

	const loaded = data.mods.filter((mod) => mod.status === "loaded").length;

	return h(
		"div",
		{
			style: rootStyle(),
			onClick: (e) => e.stopPropagation(),
			onWheel: (e) => e.stopPropagation(),
		},
		headerProps(`MOD INSPECTOR  ${loaded}/${data.mods.length} loaded`, () => (state.open = false)),
		h(
			"div",
			{ style: styles.body },

			...data.mods.map((mod) =>
				h(
					"div",
					{ key: mod.id, style: styles.mod },
					h(
						"div",
						{ style: styles.modTop },
						h("span", null, `${mod.order + 1}. ${mod.name}`),
						h("span", { style: styles.badge(statusColor(mod.status)) }, mod.status),
					),
					h("div", { style: styles.meta }, `${mod.id} · v${mod.version}${mod.author ? ` · ${mod.author}` : ""}${mod.source ? ` · ${mod.source}` : ""}`),
					mod.dependencies.length > 0 ? h("div", { style: styles.meta }, `depends on: ${mod.dependencies.join(", ")}`) : null,
					h(
						"div",
						{ style: styles.meta },
						mod.hasSettings ? (mod.supportsToggle ? "has settings · can be turned off in Options → Mods" : "has settings in Options → Mods") : "no settings",
					),
					mod.error ? h("div", { style: styles.error }, mod.error) : null,
				),
			),

			data.missing.length > 0
				? h(
						"div",
						{ style: styles.section },
						h("div", { style: { color: COLORS.blocked, marginBottom: "4px" } }, "USED BY THIS SAVE BUT NOT INSTALLED"),
						...data.missing.map((id) => h("div", { key: id, style: styles.meta }, id)),
					)
				: null,

			data.diagnostics.length > 0
				? h(
						"div",
						{ style: styles.section },
						h("div", { style: { color: COLORS.failed, marginBottom: "4px" } }, "DIAGNOSTICS"),
						...data.diagnostics.map((entry, index) =>
							h("div", { key: index, style: styles.meta }, `[${entry.code}]${entry.modId ? ` ${entry.modId}` : ""}: ${entry.message}`),
						),
					)
				: null,

			typeState.drift.length > 0
				? h(
						"div",
						{ style: styles.section },
						h("div", { style: { color: COLORS.failed, marginBottom: "4px" } }, "TYPE ID DRIFT"),
						h("div", { style: { ...styles.meta, marginBottom: "4px" } }, "Ids moved since this save was written. It may now read the wrong elements."),
						...typeState.drift.map((entry) =>
							h(
								"div",
								{ key: `${entry.kind}/${entry.id}`, style: styles.error },
								`${entry.kind}/${entry.id}: was ${entry.was} → ${entry.now === null ? "missing" : entry.now}`,
							),
						),
					)
				: null,

			typeState.current && countModdedTypes(typeState.current) > 0
				? h(
						"div",
						{ style: styles.section },
						h(
							"div",
							{ style: { color: COLORS.accent, marginBottom: "4px" } },
							`REGISTERED TYPE IDS  ${countModdedTypes(typeState.current)}${typeState.firstRun ? " · snapshot saved" : ""}`,
						),
						// Sandustry registers its own content through the same Sandkit
						// registry, so most of these belong to the base game.
						h("div", { style: { ...styles.meta, marginBottom: "4px" } }, "includes the game's own content, not just mods"),
						...Object.entries(typeState.current.elements).map(([id, value]) => h("div", { key: `e/${id}`, style: styles.meta }, `element ${id} = ${value}`)),
						...Object.entries(typeState.current.matters).map(([id, value]) => h("div", { key: `m/${id}`, style: styles.meta }, `matter ${id} = ${value}`)),
					)
				: null,

			h(
				"div",
				{ style: { display: "flex", gap: "8px", alignItems: "center", marginTop: "10px" } },
				h("button", { style: styles.button, onClick: () => copyReport(data) }, "Copy report"),
				h("span", { style: styles.meta }, "alt+I to close"),
			),
		),
	);
}

// =================== SETUP ===================

window.addEventListener(
	"keydown",
	(event) => {
		if (!isEnabled() || !event.altKey || event.code !== "KeyI") return;
		state.open = !state.open;
		event.preventDefault();
		event.stopPropagation();
	},
	true,
);

const disposePanel = safe(() => api.ui.inject("mod-inspector-panel", InspectorPanel));
if (!disposePanel) console.warn(`[${MOD_ID}] api.ui.inject failed - panel unavailable`);

// A silent failure is exactly the problem this mod exists to solve, so when the
// report contains one, say so instead of waiting to be asked.
//
// The report cannot be read at entry time: the game assigns session.externalMods
// only after every mod has finished executing, so this has to wait.
let inspected = false;

function checkForFailures() {
	if (state.autoOpened) return;
	if (!isEnabled() || !setting("openOnFailure", true)) return;

	const data = report();
	if (!data) return;

	// Drifted type ids are a silent save-corruption risk, so they count as a
	// problem worth interrupting for.
	const failures = countFailures(data) + typeState.drift.length;
	if (failures === 0) return;

	state.autoOpened = true;
	state.open = true;
	safe(() => api.ui.toast(`${failures} mod problem${failures === 1 ? "" : "s"} detected - open Mod Inspector from the main menu`));
}

// Registrations happen while mods execute, and session.externalMods is only
// assigned once they all finish - so both of these have to wait.
function onWorldReady() {
	if (inspected) return;
	if (!safe(() => sandkit.state.session.externalMods)) return;
	inspected = true;

	refreshTypeState();
	checkForFailures();
}

safe(() => api.events.on("game:ready", onWorldReady));
// Fallback in case that event already fired or is named differently here.
setTimeout(onWorldReady, 4000);

console.log(`[${MOD_ID}] loaded`);
