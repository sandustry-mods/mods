// Extra Video Settings - exposes working engine settings that have no control
// in the options menu.
//
// Runs inside `new Function("__sandkit", ...)` wrapped in an async IIFE, so this
// file is a plain script: no import/export, but top-level await is available and
// `sandkit` is already in scope.

const api = sandkit.api;
const MOD_ID = "uolkx.extra-settings";

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

// These live on the game's own settings object. The renderer reads
// disableShadows and lockSkyColor into shader uniforms every frame, so writing
// them takes effect immediately. disableBackgroundShader is only acted on when
// the options window closes, so it needs an explicit toggle call.
const FIELDS = ["disableShadows", "disableBackgroundShader", "lockSkyColor"];

function gameSettings() {
	return safe(() => sandkit.state.session.settings);
}

function apply(reason) {
	const settings = gameSettings();
	if (!settings) {
		console.warn(`[${MOD_ID}] game settings unavailable, skipping apply`);
		return;
	}

	// Master switch, standing in for the enable/disable the game does not have.
	// When off we actively write the vanilla defaults back rather than just
	// skipping, otherwise the last applied values would linger.
	const on = (() => {
		const value = safe(() => api.settings.get("enabled"));
		return typeof value === "boolean" ? value : true;
	})();

	const applied = {};
	for (const field of FIELDS) {
		const value = on ? safe(() => api.settings.get(field)) : false;
		if (typeof value !== "boolean") continue;
		settings[field] = value;
		applied[field] = value;
	}

	// The sky filter is attached/detached rather than read per frame.
	if (typeof applied.disableBackgroundShader === "boolean") {
		const toggled = safe(() => {
			sandkit.state.session.rendering.pixi.toggleSkyFilter(!applied.disableBackgroundShader);
			return true;
		});
		if (!toggled) console.warn(`[${MOD_ID}] could not toggle the sky filter; it may apply after reopening options`);
	}

	console.log(`[${MOD_ID}] applied (${reason})`, applied);
}

// Re-apply whenever the player changes a toggle in the mod settings UI.
safe(() => api.settings.onChange(() => apply("settings changed")));

apply("startup");

safe(() => api.ui.toast("Extra video settings loaded"));
