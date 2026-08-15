// Power Monitor - energy balance readout.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.

const api = sandkit.api;
const React = sandkit.react;
const h = React.createElement;
const MOD_ID = "uolkx.power-monitor";

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

// Rolling window used for every per-second figure.
const WINDOW_MS = 5000;
const SAMPLE_MS = 250;

const COLORS = {
	positive: "#7fe0a0",
	negative: "#ff8f8f",
	dim: "#8ba3ba",
	amber: "#ffc46b",
};

const state = {
	// Alt+G toggles this for the session; the setting below is the persistent
	// master switch, standing in for the enable/disable the game does not have.
	enabled: true,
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

const balance = {
	// { time, amount, key } per turbine firing.
	generation: [],
	// { time, energy } samples of stored energy.
	samples: [],
	lastSample: 0,
	turbineCount: null,
	lastCount: 0,
};

// =================== SOURCES ===================

function readEnergy() {
	const shared = safe(() => sandkit.state.shared.energy[0]);
	if (typeof shared === "number") return shared;
	return safe(() => sandkit.state.store.resources.energy);
}

// The game already emits this from the simulation worker whenever steam hands
// its stored energy to a turbine, so output is exact rather than inferred.
safe(() =>
	api.events.on("steamTurbine:energyGenerated", (payload) => {
		if (!payload) return;
		const amount = payload.energyAmount;
		if (typeof amount !== "number") return;
		balance.generation.push({
			time: performance.now(),
			amount,
			key: `${payload.turbineX},${payload.turbineY}`,
		});
	}),
);

function trim(now) {
	const cutoff = now - WINDOW_MS;
	while (balance.generation.length > 0 && balance.generation[0].time < cutoff) balance.generation.shift();
	while (balance.samples.length > 0 && balance.samples[0].time < cutoff) balance.samples.shift();
}

function sampleEnergy(now) {
	if (now - balance.lastSample < SAMPLE_MS) return;
	balance.lastSample = now;
	const energy = readEnergy();
	if (typeof energy === "number") balance.samples.push({ time: now, energy });
}

function countTurbines(now) {
	// Cheap enough, but there is no reason to walk every structure each frame.
	if (balance.turbineCount !== null && now - balance.lastCount < 2000) return;
	balance.lastCount = now;
	let count = 0;
	const ok = safe(() => {
		api.structures.forEachOfType("steamTurbine", () => count++);
		return true;
	});
	balance.turbineCount = ok ? count : null;
}

function computeBalance() {
	const now = performance.now();
	sampleEnergy(now);
	countTurbines(now);
	trim(now);

	// Production: exact, summed over the window.
	let produced = 0;
	const active = new Set();
	for (const entry of balance.generation) {
		produced += entry.amount;
		active.add(entry.key);
	}

	const span = balance.generation.length > 0 ? Math.max(WINDOW_MS, now - balance.generation[0].time) : WINDOW_MS;
	const production = (produced / span) * 1000;

	// Net: slope of stored energy across the sample window.
	let net = null;
	if (balance.samples.length >= 2) {
		const first = balance.samples[0];
		const last = balance.samples[balance.samples.length - 1];
		const dt = (last.time - first.time) / 1000;
		if (dt > 0.5) net = (last.energy - first.energy) / dt;
	}

	// Consumption is what production does not account for. Sources the game does
	// not announce (a Voltblub on a power brick, for one) land here as a bias,
	// so this stays labelled as an estimate.
	const consumption = net === null ? null : Math.max(0, production - net);

	return {
		production,
		net,
		consumption,
		activeTurbines: active.size,
		totalTurbines: balance.turbineCount,
		energy: readEnergy(),
	};
}

// Recent output shaped into a small sparkline, one bucket per quarter second.
function sparkline() {
	const now = performance.now();
	const buckets = 20;
	const width = WINDOW_MS / buckets;
	const values = new Array(buckets).fill(0);

	for (const entry of balance.generation) {
		const index = Math.floor((entry.time - (now - WINDOW_MS)) / width);
		if (index >= 0 && index < buckets) values[index] += entry.amount;
	}
	return values;
}

// =================== UI ===================

const panelStyle = {
	position: "fixed",
	left: "12px",
	bottom: "12px",
	zIndex: 2147483646,
	minWidth: "202px",
	padding: "8px 10px",
	background: "rgba(10,13,18,0.94)",
	border: "1px solid rgba(255,196,107,0.32)",
	borderRadius: "5px",
	color: "#e6e2d5",
	font: "11px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace",
	pointerEvents: "none",
	userSelect: "none",
	boxShadow: "0 4px 18px rgba(0,0,0,0.55)",
};

function row(label, value, color) {
	return h(
		"div",
		{ key: label, style: { display: "flex", justifyContent: "space-between", gap: "12px" } },
		h("span", { style: { color: COLORS.dim } }, label),
		h("span", { style: color ? { color } : null }, value),
	);
}

function Sparkline({ values }) {
	const peak = Math.max(1, ...values);
	return h(
		"div",
		{ style: { display: "flex", alignItems: "flex-end", gap: "1px", height: "18px", marginTop: "4px" } },
		...values.map((value, index) =>
			h("div", {
				key: index,
				style: {
					flex: 1,
					height: `${Math.max(2, (value / peak) * 100)}%`,
					background: value > 0 ? COLORS.amber : "rgba(255,255,255,0.07)",
					borderRadius: "1px",
				},
			}),
		),
	);
}

function PowerPanel() {
	const [, bump] = React.useState(0);

	React.useEffect(() => {
		const id = setInterval(() => bump((v) => v + 1), 150);
		return () => clearInterval(id);
	}, []);

	if (!isEnabled() || !inGame()) return null;

	const b = computeBalance();
	const netColor = b.net === null ? null : b.net >= 0 ? COLORS.positive : COLORS.negative;
	const netText = b.net === null ? "measuring…" : `${b.net >= 0 ? "+" : ""}${b.net.toFixed(1)}/s`;

	return h(
		"div",
		{ style: panelStyle },
		h("div", { style: { color: COLORS.amber, letterSpacing: "0.05em", marginBottom: "4px" } }, "POWER"),
		row("stored", typeof b.energy === "number" ? Math.round(b.energy).toLocaleString() : "?"),
		row("turbines", b.totalTurbines === null ? `${b.activeTurbines} active` : `${b.activeTurbines} / ${b.totalTurbines}`),
		row("production", `${b.production.toFixed(1)}/s`, COLORS.amber),
		row("net", netText, netColor),
		row("consumption", b.consumption === null ? "—" : `≈ ${b.consumption.toFixed(1)}/s`),
		h(Sparkline, { values: sparkline() }),
		h("div", { style: { color: "#6f8494", fontSize: "9px", marginTop: "6px" } }, "alt+G to toggle"),
	);
}

// =================== SETUP ===================

window.addEventListener(
	"keydown",
	(event) => {
		if (!event.altKey || event.code !== "KeyG") return;
		state.enabled = !state.enabled;
		safe(() => api.ui.toast(`Power monitor ${state.enabled ? "on" : "off"}`));
		event.preventDefault();
		event.stopPropagation();
	},
	true,
);

const disposePanel = safe(() => api.ui.inject("power-monitor-panel", PowerPanel));

if (!disposePanel) console.warn(`[${MOD_ID}] api.ui.inject failed - panel unavailable`);

console.log(`[${MOD_ID}] loaded`);
safe(() => api.ui.toast("Power monitor ready - alt+G to toggle"));
