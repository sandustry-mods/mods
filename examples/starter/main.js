// Starter - the smallest Sandustry mod that is still correct.
//
// Four things every mod needs, and each one has a trap attached. Read the
// comments; the code itself is deliberately boring.
//
// Copy this folder into your mods folder, rename it, change the `id` in
// modinfo.json, and start deleting what you do not need.

// ---------------------------------------------------------------------------
// 1. This file is a SCRIPT, not a module.
//
// The game compiles it with `new Function("__sandkit", ...)` wrapped in an async
// IIFE. So: top-level `await` works, and `sandkit` is already in scope. But an
// `import` or `export` anywhere in this file throws `Unexpected token 'export'`
// and the entry silently never runs - the mod appears in the list, does nothing,
// and says nothing. This is the single most common way to lose an afternoon.
// ---------------------------------------------------------------------------

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;

const MOD_ID = "example.starter";

// A helper for calls that are allowed to fail. Note what it is NOT used for:
// registration. See point 4.
function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

// ---------------------------------------------------------------------------
// 2. Settings, and the `enabled` convention.
//
// A mod only appears in Options -> Mods if it declares a non-empty
// `configSchema`. That is the game's behaviour, not a choice.
//
// The game also has no built-in way to switch a mod off without unsubscribing,
// so every mod in this repository makes `enabled` its first setting and checks
// it everywhere. Adopting that is what makes a mod list manageable.
//
// Field types are `number`, `boolean` and `choice`. There is no free-text field,
// which is why the label below is a choice rather than a string - the loader
// rejects the whole manifest otherwise, and the mod never loads.
// ---------------------------------------------------------------------------

function setting(name, fallback) {
	const value = safe(() => api.settings.get(name));
	if (typeof fallback === "boolean") return typeof value === "boolean" ? value : fallback;
	if (typeof fallback === "string") return typeof value === "string" ? value : fallback;
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

const isEnabled = () => setting("enabled", true);

// ---------------------------------------------------------------------------
// 3. Scene gating, written as a hide-list.
//
// Injected UI lives in an overlay slot that draws above every screen, including
// the main menu, and stays mounted after leaving a world. So a panel that does
// not check the scene will sit on top of the title screen.
//
// Write the check as a hide-list - suppress on scenes you positively recognise
// as menus - and never as a show-list. If the scene ids ever shift, a hide-list
// shows your UI somewhere slightly wrong; a show-list blanks it everywhere.
//
// Scene: MainMenu = 1, Intro = 2, Deploy = 3, Game = 4.
// ---------------------------------------------------------------------------

function inGame() {
	const active = safe(() => api.scene.getActive());
	if (active === undefined || active === null) return true;

	const Scene = safe(() => sandkit.enums.Scene) || {};
	const menus = [Scene.MainMenu, Scene.Intro].filter((v) => typeof v === "number");
	if (menus.length > 0) return !menus.includes(active);
	return active !== 1 && active !== 2;
}

// ---------------------------------------------------------------------------
// The panel itself. Plain React through `sandkit.react` - no JSX, because this
// file is never compiled.
//
// The component re-renders on its own timer. The game does not push updates
// into injected UI, so anything that reflects live state has to poll.
// ---------------------------------------------------------------------------

const panelStyle = {
	position: "absolute",
	top: "12px",
	left: "12px",
	padding: "8px 10px",
	background: "rgba(12,14,18,0.82)",
	border: "1px solid rgba(255,255,255,0.14)",
	borderRadius: "4px",
	color: "#e7e9ed",
	font: "11px ui-monospace, Menlo, monospace",
	pointerEvents: "none",
	zIndex: 10,
};

function StarterPanel() {
	const [tick, bump] = React.useState(0);

	React.useEffect(() => {
		const id = setInterval(() => bump((v) => v + 1), 250);
		return () => clearInterval(id);
	}, []);

	// Both gates, every render. Cheap, and it means toggling the setting takes
	// effect immediately instead of after a reload.
	if (!isEnabled() || !inGame()) return null;

	const mouse = safe(() => api.input.getMouseCellPosition()) || { x: 0, y: 0 };

	return h(
		"div",
		{ style: panelStyle },
		h("div", { style: { color: "#3cc6ec", marginBottom: "4px" } }, setting("label", "Hello")),
		h("div", null, `cell  ${mouse.x}, ${mouse.y}`),
		h("div", { style: { color: "#868d98" } }, `tick  ${tick}`),
	);
}

// ---------------------------------------------------------------------------
// 4. Registration is one-way, so it must fail loudly.
//
// UI injection, energy types, structures, event subscriptions and processors
// cannot be undone at runtime. Wrapping them in a quiet `safe()` that swallows
// the error turns a total failure into a mod that loads and does nothing - which
// is far harder to diagnose than a stack trace. Log, and say what was lost.
// ---------------------------------------------------------------------------

const disposePanel = safe(() => api.ui.inject("starter-panel", StarterPanel));
if (!disposePanel) console.error(`[${MOD_ID}] ui.inject failed - the panel will not appear`);

// A repeating timer on the main thread. Anything that has to see individual
// particles move belongs in a worker entry instead - see the cookbook.
try {
	api.triggers.register(`${MOD_ID}:tick`, {
		interval: 1000,
		callback: async () => {
			if (!isEnabled()) return;
			// Real work goes here. Keep it short: this runs on the render thread.
		},
	});
} catch (e) {
	console.error(`[${MOD_ID}] trigger registration failed:`, e);
}

console.log(`[${MOD_ID}] loaded`);
