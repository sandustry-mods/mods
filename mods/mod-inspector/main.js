// Mod Inspector - shows what loaded, what failed, and why.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.
//
// Since 0.2 the panel also talks to `window.electron` - the game's own Electron
// preload bridge, reachable because mod entries run in the same renderer. That
// is what powers the Workshop dashboard, the local-mod upload button and the
// DevTools shortcut. The bridge sits OUTSIDE the Sandkit apiVersion guarantee
// (same category as sandkit.engine.api), so every call is wrapped and every
// panel that depends on it degrades to a plain "bridge unavailable" line rather
// than taking the inspector down.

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

// Await an electron invoke without letting a rejected promise or a missing
// method surface anywhere. Returns null on any failure - callers treat null as
// "unknown", never as an error state worth showing.
async function attempt(fn) {
	try {
		return await fn();
	} catch (e) {
		return null;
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
	tab: "loaded",
};

// The preload bridge. Absent on a build that removes or renames it, in which
// case everything below that uses it quietly reports "unavailable".
const bridge = safe(() => window.electron) || null;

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
		const workshop = record?.workshop || null;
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
			// Kept separately from the display string so the Workshop dashboard can
			// look this mod up by item id.
			itemId: workshop && workshop.itemId ? String(workshop.itemId) : null,
			// Where the mod came from - useful when a local copy shadows a
			// subscribed one with the same id.
			source: (() => {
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

// =================== LIVE DATA (window.electron) ===================

// Everything fetched over the bridge, cached so opening the panel does not
// hammer Steam. `refresh(true)` is wired to a button; the plain call happens
// once when the panel opens.
const live = {
	fetchedAt: 0,
	fetching: false,
	patching: null,
	// [{id, name, version, author, folderName, publishedFileId}]
	localMods: null,
	// Discovery diagnostics - includes local mods that failed validation so
	// early they never made it into session.externalMods.
	discoveryDiagnostics: null,
	// itemId -> { state, item, download } - see the bitflag table below.
	workshop: new Map(),
	uploadBusy: null,
	uploadResult: null,
};

// steamworks item state bitflags, from the game's own platform layer:
// 1 Subscribed, 2 LegacyItem, 4 Installed, 8 NeedsUpdate, 16 Downloading,
// 32 DownloadPending.
const STATE_NEEDS_UPDATE = 8;
const STATE_DOWNLOADING = 16;
const STATE_DOWNLOAD_PENDING = 32;

const VISIBILITY = { 0: "public", 1: "friends only", 2: "private", 3: "unlisted" };

function visibilityLabel(value) {
	if (typeof value === "number") return VISIBILITY[value] || `visibility ${value}`;
	if (typeof value === "string") return value.toLowerCase();
	return null;
}

function isUnlisted(value) {
	return value === 3 || (typeof value === "string" && /unlist/i.test(value));
}

// Every Workshop item id the inspector knows a reason to ask about: loaded
// workshop mods, plus the user's own published mods (a local folder with a
// workshop.json). The second set is what marks a dashboard row as YOURS.
function knownItemIds(data) {
	const ids = new Map(); // id -> { modName, yours }
	for (const mod of (data && data.mods) || []) {
		if (mod.itemId) ids.set(mod.itemId, { modName: mod.name, yours: false });
	}
	for (const local of live.localMods || []) {
		if (!local.publishedFileId) continue;
		const existing = ids.get(local.publishedFileId);
		if (existing) existing.yours = true;
		else ids.set(local.publishedFileId, { modName: local.name, yours: true });
	}
	return ids;
}

async function refreshLive(force) {
	if (!bridge || live.fetching) return;
	if (!force && Date.now() - live.fetchedAt < 15000) return;
	live.fetching = true;
	if (repaint) repaint((v) => v + 1);

	live.patching = safe(() => bridge.isFilePatchingActiveSync(), null);

	const localList = await attempt(() => bridge.localMods.list());
	live.localMods = localList && localList.ok && Array.isArray(localList.data) ? localList.data : null;

	const discovery = await attempt(() => bridge.platform.workshop.getSandkitMods());
	live.discoveryDiagnostics =
		discovery && discovery.ok && discovery.data && Array.isArray(discovery.data.diagnostics)
			? discovery.data.diagnostics
			: null;

	const ids = knownItemIds(report());
	const next = new Map();
	for (const [itemId, meta] of ids) {
		const stateResult = await attempt(() => bridge.platform.workshop.getState(itemId));
		const itemResult = await attempt(() => bridge.platform.workshop.getItem(itemId));
		const bits = stateResult && stateResult.ok && typeof stateResult.data === "number" ? stateResult.data : null;

		let download = null;
		if (bits !== null && bits & (STATE_DOWNLOADING | STATE_DOWNLOAD_PENDING)) {
			const info = await attempt(() => bridge.platform.workshop.downloadInfo(itemId));
			if (info && info.ok && info.data) download = info.data;
		}

		next.set(itemId, {
			...meta,
			state: bits,
			item: itemResult && itemResult.ok ? itemResult.data : null,
			download,
		});
	}
	live.workshop = next;

	live.fetchedAt = Date.now();
	live.fetching = false;
	if (repaint) repaint((v) => v + 1);
}

function openWorkshopPage(itemId) {
	safe(() => bridge.openExternalBrowser(`https://steamcommunity.com/sharedfiles/filedetails/?id=${itemId}`));
}

// Upload reads name, description and version straight out of modinfo.json and
// uses version as the change note - which is why the confirm dialog nags about
// bumping it. New items are created Unlisted; the dashboard tab is where that
// state stays visible until it is flipped on the Workshop page.
async function uploadLocalMod(local) {
	if (live.uploadBusy) return;

	const updating = !!local.publishedFileId;
	const message = updating
		? `Update "${local.name}" (${local.publishedFileId}) on the Workshop?\n\nThe version in modinfo.json (${local.version}) becomes the change note - bump it first if you have not.`
		: `Upload "${local.name}" to the Workshop as a new item?\n\nIt will be created Unlisted; visibility is switched on its Workshop page.`;

	const confirmed = await attempt(() => api.ui.confirm(message, "Mod Inspector"));
	if (confirmed !== true) return;

	live.uploadBusy = local.id;
	live.uploadResult = null;
	if (repaint) repaint((v) => v + 1);

	const result = await attempt(() => bridge.localMods.upload(local.id));
	live.uploadBusy = null;

	if (result && result.ok) {
		const itemId = result.publishedFileId || local.publishedFileId;
		live.uploadResult = { id: local.id, ok: true, text: `${updating ? "Updated" : "Uploaded"} - Workshop item ${itemId || "created"}` };
		safe(() => api.ui.toast(`${local.name}: ${updating ? "updated on" : "uploaded to"} the Workshop`));
		refreshLive(true);
	} else {
		const code = (result && result.errorCode) || "bridge_unavailable";
		live.uploadResult = { id: local.id, ok: false, text: `Upload failed: ${code}` };
		safe(() => api.ui.toast(`${local.name}: upload failed (${code})`));
	}
	if (repaint) repaint((v) => v + 1);
}

function formatAge(unixSeconds) {
	if (typeof unixSeconds !== "number" || unixSeconds <= 0) return null;
	const days = Math.floor((Date.now() / 1000 - unixSeconds) / 86400);
	if (days <= 0) return "today";
	if (days === 1) return "1 day ago";
	if (days < 60) return `${days} days ago`;
	return `${Math.floor(days / 30)} months ago`;
}

function downloadPercent(download) {
	const current = Number(download && download.current);
	const total = Number(download && download.total);
	if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return null;
	return Math.floor((current / total) * 100);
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

// The full element definitions, for the registry tab: the swatch colour is the
// same metaColor the game tints the element with.
function elementRegistry() {
	const registry = safe(() => sandkit.state.sandkit.mods.elements);
	if (!registry) return [];
	return Object.entries(registry)
		.map(([id, definition]) => ({
			id,
			type: typeof definition?.elementType === "number" ? definition.elementType : null,
			density: typeof definition?.density === "number" ? definition.density : null,
			matterType: typeof definition?.matterType === "number" ? definition.matterType : null,
			color:
				typeof definition?.metaColor === "number"
					? `#${definition.metaColor.toString(16).padStart(6, "0")}`
					: null,
		}))
		.sort((a, b) => (a.type ?? 0) - (b.type ?? 0));
}

function matterNames() {
	const MatterType = safe(() => sandkit.enums.MatterType) || {};
	const out = {};
	for (const [name, value] of Object.entries(MatterType)) {
		if (typeof value === "number" && !/^\d+$/.test(name)) out[value] = name;
	}
	return out;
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
	if (live.patching === true) lines.push("File patching is ACTIVE - at least one mod rewrites game js.");
	lines.push("");

	for (const mod of data.mods) {
		lines.push(`${mod.order + 1}. [${mod.status}] ${mod.name} ${mod.version} (${mod.id})`);
		if (mod.author) lines.push(`   author: ${mod.author}`);
		if (mod.source) lines.push(`   source: ${mod.source}`);
		if (mod.dependencies.length > 0) lines.push(`   depends on: ${mod.dependencies.join(", ")}`);
		if (mod.error) lines.push(`   error: ${mod.error}`);

		const entry = mod.itemId ? live.workshop.get(mod.itemId) : null;
		if (entry) {
			const flags = [];
			if (entry.state !== null && entry.state & STATE_NEEDS_UPDATE) flags.push("NEEDS UPDATE");
			if (entry.state !== null && entry.state & (STATE_DOWNLOADING | STATE_DOWNLOAD_PENDING)) flags.push("downloading");
			if (entry.item && isUnlisted(entry.item.visibility)) flags.push("unlisted");
			if (entry.item && entry.item.banned) flags.push("BANNED");
			if (flags.length > 0) lines.push(`   workshop: ${flags.join(", ")}`);
		}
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

	if (live.discoveryDiagnostics && live.discoveryDiagnostics.length > 0) {
		lines.push("");
		lines.push("Discovery diagnostics (before load):");
		for (const entry of live.discoveryDiagnostics) {
			lines.push(`   [${entry.code || "?"}] ${entry.modId || entry.folder || "-"}: ${entry.message || ""}`);
		}
	}

	if (live.localMods && live.localMods.length > 0) {
		lines.push("");
		lines.push("Local mods folder:");
		for (const local of live.localMods) {
			lines.push(
				`   ${local.name} ${local.version} (${local.id})` +
					(local.publishedFileId ? ` - published as ${local.publishedFileId}` : " - not published"),
			);
		}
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
	violet: "#b78bff",
};

const styles = {
	// Position is applied dynamically: centred until the panel gets dragged.
	root: {
		position: "fixed",
		zIndex: 2147483646,
		width: "min(600px, calc(100vw - 40px))",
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
	tabs: {
		display: "flex",
		gap: "2px",
		padding: "6px 12px 0",
		borderBottom: `1px solid ${COLORS.border}`,
	},
	tab: (on) => ({
		padding: "4px 10px",
		background: on ? "rgba(140,196,255,0.16)" : "transparent",
		border: `1px solid ${on ? COLORS.border : "transparent"}`,
		borderBottom: "none",
		borderRadius: "4px 4px 0 0",
		color: on ? COLORS.accent : COLORS.dim,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
		letterSpacing: "0.05em",
	}),
	body: { padding: "8px 12px 12px", overflowY: "auto" },
	mod: { padding: "7px 0", borderBottom: "1px solid rgba(255,255,255,0.06)" },
	modTop: { display: "flex", justifyContent: "space-between", gap: "10px", alignItems: "baseline" },
	meta: { color: COLORS.dim, fontSize: "10px" },
	error: { color: COLORS.failed, fontSize: "10px", marginTop: "3px", whiteSpace: "pre-wrap" },
	badge: (color) => ({ color, fontSize: "10px", whiteSpace: "nowrap" }),
	chip: (color) => ({
		display: "inline-block",
		padding: "0 5px",
		marginLeft: "6px",
		border: `1px solid ${color}`,
		borderRadius: "3px",
		color,
		fontSize: "9px",
		whiteSpace: "nowrap",
	}),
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
	smallButton: {
		padding: "1px 7px",
		background: "rgba(255,255,255,0.08)",
		border: `1px solid ${COLORS.border}`,
		borderRadius: "3px",
		color: COLORS.text,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
	},
	link: {
		background: "none",
		border: "none",
		padding: 0,
		color: COLORS.accent,
		cursor: "pointer",
		font: "inherit",
		fontSize: "10px",
		textDecoration: "underline",
	},
	swatch: (color) => ({
		display: "inline-block",
		width: "10px",
		height: "10px",
		marginRight: "6px",
		background: color || "#666",
		borderRadius: "2px",
		border: "1px solid rgba(0,0,0,0.55)",
		verticalAlign: "-1px",
	}),
	footer: {
		display: "flex",
		gap: "8px",
		alignItems: "center",
		flexWrap: "wrap",
		padding: "8px 12px",
		borderTop: `1px solid ${COLORS.border}`,
	},
};

function statusColor(status) {
	if (status === "loaded") return COLORS.loaded;
	if (status === "failed") return COLORS.failed;
	if (status === "blocked") return COLORS.blocked;
	return COLORS.dim;
}

// =================== PANEL PIECES ===================

function workshopChips(itemId) {
	if (!itemId) return [];
	const entry = live.workshop.get(itemId);
	if (!entry) return [];

	const chips = [];
	if (entry.state !== null && entry.state & (STATE_DOWNLOADING | STATE_DOWNLOAD_PENDING)) {
		const percent = downloadPercent(entry.download);
		chips.push(h("span", { key: "dl", style: styles.chip(COLORS.accent) }, percent === null ? "downloading" : `downloading ${percent}%`));
	} else if (entry.state !== null && entry.state & STATE_NEEDS_UPDATE) {
		chips.push(h("span", { key: "upd", style: styles.chip(COLORS.blocked) }, "update pending"));
	}
	if (entry.item && isUnlisted(entry.item.visibility)) {
		chips.push(h("span", { key: "vis", style: styles.chip(COLORS.blocked) }, "unlisted"));
	}
	if (entry.item && entry.item.banned) {
		chips.push(h("span", { key: "ban", style: styles.chip(COLORS.failed) }, "banned"));
	}
	if (entry.yours) {
		chips.push(h("span", { key: "own", style: styles.chip(COLORS.violet) }, "yours"));
	}
	return chips;
}

function sourceLine(mod) {
	const bits = [`${mod.id} · v${mod.version}`];
	if (mod.author) bits.push(mod.author);
	const children = [bits.join(" · ")];
	if (mod.source) {
		children.push(" · ");
		if (mod.itemId && bridge) {
			children.push(
				h("button", { style: styles.link, onClick: () => openWorkshopPage(mod.itemId), title: "Open the Workshop page" }, mod.source),
			);
		} else {
			children.push(mod.source);
		}
	}
	return h("div", { style: styles.meta }, ...children);
}

function LoadedTab({ data }) {
	return h(
		"div",
		null,
		...data.mods.map((mod) =>
			h(
				"div",
				{ key: mod.id, style: styles.mod },
				h(
					"div",
					{ style: styles.modTop },
					h("span", null, `${mod.order + 1}. ${mod.name}`, ...workshopChips(mod.itemId)),
					h("span", { style: styles.badge(statusColor(mod.status)) }, mod.status),
				),
				sourceLine(mod),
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
	);
}

function WorkshopTab({ data }) {
	if (!bridge) return h("div", { style: styles.meta }, "The desktop bridge is unavailable in this build - no Workshop data.");

	const rows = [...live.workshop.entries()];
	// The player's own published mods first - they are the ones with a
	// visibility state worth catching.
	rows.sort((a, b) => (b[1].yours ? 1 : 0) - (a[1].yours ? 1 : 0));

	return h(
		"div",
		null,
		rows.length === 0
			? h("div", { style: styles.meta }, live.fetching ? "Fetching from Steam…" : "No Workshop items to show. Refresh below.")
			: null,
		...rows.map(([itemId, entry]) => {
			const item = entry.item;
			const visibility = item ? visibilityLabel(item.visibility) : null;
			const updated = item ? formatAge(item.timeUpdated) : null;
			return h(
				"div",
				{ key: itemId, style: styles.mod },
				h(
					"div",
					{ style: styles.modTop },
					h("span", null, item && item.title ? item.title : entry.modName || itemId, ...workshopChips(itemId)),
					bridge
						? h("button", { style: styles.smallButton, onClick: () => openWorkshopPage(itemId) }, "page")
						: null,
				),
				h(
					"div",
					{ style: styles.meta },
					[
						`item ${itemId}`,
						visibility ? `visibility: ${visibility}` : null,
						updated ? `updated ${updated}` : null,
						item && typeof item.numUpvotes === "number" ? `▲ ${item.numUpvotes} ▼ ${item.numDownvotes ?? 0}` : null,
					]
						.filter(Boolean)
						.join(" · "),
				),
			);
		}),

		live.discoveryDiagnostics && live.discoveryDiagnostics.length > 0
			? h(
					"div",
					{ style: styles.section },
					h("div", { style: { color: COLORS.blocked, marginBottom: "4px" } }, "DISCOVERY DIAGNOSTICS"),
					// Problems found while scanning mod folders - before loading, so
					// this catches manifests broken too early for the LOADED tab.
					...live.discoveryDiagnostics.map((entry, index) =>
						h(
							"div",
							{ key: index, style: styles.meta },
							`[${entry.code || "?"}]${entry.modId ? ` ${entry.modId}` : ""}${entry.folder ? ` ${entry.folder}` : ""}: ${entry.message || ""}`,
						),
					),
				)
			: null,
	);
}

function LocalTab() {
	if (!bridge) return h("div", { style: styles.meta }, "The desktop bridge is unavailable in this build - no local-mod tools.");

	return h(
		"div",
		null,
		h(
			"div",
			{ style: { display: "flex", gap: "8px", marginBottom: "4px" } },
			h("button", { style: styles.button, onClick: () => safe(() => bridge.localMods.openFolder()) }, "Open mods folder"),
		),
		live.localMods === null
			? h("div", { style: styles.meta }, live.fetching ? "Reading the mods folder…" : "Could not read the local mods list.")
			: live.localMods.length === 0
				? h("div", { style: styles.meta }, "No local mods. The folder above is where the game reads them from.")
				: null,
		...(live.localMods || []).map((local) =>
			h(
				"div",
				{ key: local.id, style: styles.mod },
				h(
					"div",
					{ style: styles.modTop },
					h("span", null, `${local.name} `, h("span", { style: styles.meta }, `v${local.version}`)),
					h(
						"button",
						{
							style: styles.smallButton,
							disabled: live.uploadBusy !== null,
							onClick: () => uploadLocalMod(local),
						},
						live.uploadBusy === local.id ? "uploading…" : local.publishedFileId ? "update workshop" : "upload",
					),
				),
				h(
					"div",
					{ style: styles.meta },
					`${local.id} · ${local.folderName}/` +
						(local.publishedFileId ? ` · published as ${local.publishedFileId}` : " · not published"),
				),
				live.uploadResult && live.uploadResult.id === local.id
					? h("div", { style: live.uploadResult.ok ? { ...styles.meta, color: COLORS.loaded } : styles.error }, live.uploadResult.text)
					: null,
			),
		),
	);
}

function TypesTab() {
	const elements = elementRegistry();
	const matters = matterNames();

	return h(
		"div",
		null,
		typeState.drift.length > 0
			? h(
					"div",
					{ style: { marginBottom: "8px" } },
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
			: h(
					"div",
					{ style: { ...styles.meta, marginBottom: "8px" } },
					typeState.firstRun ? "Snapshot saved - drift will be detected from the next load on." : "No drift: every id matches the snapshot in this save.",
				),

		h(
			"div",
			{ style: { color: COLORS.accent, marginBottom: "4px" } },
			`ELEMENT REGISTRY  ${elements.length}`,
		),
		// Sandustry registers its own content through the same Sandkit registry,
		// so most of these belong to the base game.
		h("div", { style: { ...styles.meta, marginBottom: "4px" } }, "includes the game's own content, not just mods · registration order = numeric order = save format"),
		...elements.map((element) =>
			h(
				"div",
				{ key: element.id, style: { ...styles.meta, padding: "1px 0" } },
				h("span", { style: styles.swatch(element.color) }),
				`${element.type ?? "?"}  ${element.id}`,
				element.matterType !== null && matters[element.matterType] ? `  · ${matters[element.matterType]}` : "",
				element.density !== null ? `  · density ${element.density}` : "",
			),
		),

		typeState.current && Object.keys(typeState.current.matters).length > 0
			? h(
					"div",
					{ style: styles.section },
					h("div", { style: { color: COLORS.accent, marginBottom: "4px" } }, "MATTER TYPES"),
					...Object.entries(typeState.current.matters).map(([id, value]) => h("div", { key: id, style: styles.meta }, `${value}  ${id}`)),
				)
			: null,
	);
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

const TABS = [
	["loaded", "LOADED"],
	["workshop", "WORKSHOP"],
	["local", "LOCAL"],
	["types", "TYPES"],
];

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

	// Fetch bridge data the first time the panel is actually shown, not at mod
	// load: Steam may not be ready that early, and a panel nobody opens should
	// cost nothing.
	React.useEffect(() => {
		if (state.open) refreshLive(false);
	}, [state.open]);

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
	const failures = countFailures(data);

	const body =
		state.tab === "workshop"
			? h(WorkshopTab, { data })
			: state.tab === "local"
				? h(LocalTab, null)
				: state.tab === "types"
					? h(TypesTab, null)
					: h(LoadedTab, { data });

	return h(
		"div",
		{
			style: rootStyle(),
			onClick: (e) => e.stopPropagation(),
			onWheel: (e) => e.stopPropagation(),
		},
		headerProps(
			`MOD INSPECTOR  ${loaded}/${data.mods.length} loaded` + (failures > 0 ? `  ·  ${failures} problem${failures === 1 ? "" : "s"}` : ""),
			() => (state.open = false),
		),
		h(
			"div",
			{ style: styles.tabs },
			...TABS.map(([key, label]) =>
				h(
					"button",
					{
						key,
						style: styles.tab(state.tab === key),
						onClick: () => {
							state.tab = key;
							bump((v) => v + 1);
						},
					},
					label,
				),
			),
		),
		h("div", { style: styles.body }, body),
		h(
			"div",
			{ style: styles.footer },
			h("button", { style: styles.button, onClick: () => copyReport(data) }, "Copy report"),
			bridge
				? h("button", { style: styles.button, disabled: live.fetching, onClick: () => refreshLive(true) }, live.fetching ? "Refreshing…" : "Refresh")
				: null,
			bridge ? h("button", { style: styles.button, onClick: () => safe(() => bridge.openDevTools()) }, "DevTools") : null,
			live.patching === true
				? h("span", { style: { ...styles.meta, color: COLORS.blocked } }, "● file patches active")
				: null,
			h("span", { style: { ...styles.meta, marginLeft: "auto" } }, "alt+I to close"),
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

// =================== AUTO-OPEN IN THE MENU ===================

// Mods execute during the FIRST world initialisation, so on a cold boot there
// is no inspector (and no report) until a world has been loaded once. From then
// on, every return to the main menu is a natural moment to show the report -
// once per session, so closing it means closed.
let menuShown = false;

setInterval(() => {
	if (menuShown) return;
	if (state.open) {
		// Already open (the failure auto-open beat us to it) - do not reopen
		// after the player closes it.
		menuShown = true;
		return;
	}
	if (!isEnabled() || !setting("openOnMenu", true)) return;
	// Only the menu itself - never mid-game, and Deploy/loading counts as game.
	if (inGame()) return;
	if (!report()) return;

	menuShown = true;
	state.open = true;
	if (repaint) repaint((v) => v + 1);
}, 1000);

console.log(`[${MOD_ID}] loaded (desktop bridge: ${bridge ? "available" : "unavailable"})`);
