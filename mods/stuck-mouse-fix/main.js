// Stuck Mouse Button Fix - hands the game a `mouseup` it never received.
//
// Runs inside `new Function("__sandkit", ...)`, so this file is a plain script:
// no import/export, top-level await available, `sandkit` already in scope.
//
// WHY THIS EXISTS
// The game keeps each mouse button in a small state machine under
// `session.input.keys` ("MouseLeft" / "MouseMiddle" / "MouseRight"), driven by two
// listeners that are not registered on the same element: `mousedown` on the canvas,
// `mouseup` on `document.body`. A button only walks Pressed -> Released -> Up when
// that body handler runs. Anything that swallows the release leaves the key at
// Pressed forever, and every consumer that polls it - the vacuum's shoot-out spray
// reads `input.keys.MouseRight` directly on each frame, the corraller, the pipe and
// wall right-click tools - keeps firing until the game is restarted.
//
// Three ways the release goes missing, the first one measured on macOS from a log
// of the running game:
//   1. macOS delivers NO release event for the right button whatsoever. The left
//      button produces `pointerup` then `mouseup`; the right produces `mousedown`,
//      then `contextmenu` from the same press, and then nothing - no `mouseup`, no
//      `pointerup`, no `auxclick`, not even to a capture listener on `window`. So
//      the button stays held until some later event reports the button state, and
//      a player who releases without moving the mouse keeps spraying.
//   2. The body's `mouseleave` handler resets MouseLeft by name and leaves
//      MouseMiddle and MouseRight held. Take the cursor off the window with the
//      right button down and it never comes back up.
//   3. The release only counts if it actually bubbles to `document.body`. An
//      overlay calling stopPropagation or a release reported under a different
//      button number than the press both bypass it.
//
// WHAT DOES NOT WORK, measured rather than assumed: calling `preventDefault()` on
// the right-button `mousedown` - the usual advice for this on macOS - does not stop
// `contextmenu` from firing and does not bring the release back. Neither does
// cancelling `contextmenu` itself, which the game already does. The main process
// registers no `context-menu` handler either, so nothing in the app is showing a
// menu to blame. From the renderer there is no way to observe that release, which
// is why the `buttons` bitmask on the next pointer event is the mechanism here and
// not a fallback.
//
// This mod stays at the DOM level on purpose. Rather than writing into the game's
// input state - which would skip the `released` handlers that tools like the
// corraller rely on - it dispatches the missing `mouseup` on `document.body`, the
// element the game already listens to. The key then leaves the held state through
// the game's own state machine, exactly as a real release would.

const api = sandkit.api;
const MOD_ID = "uolkx.stuck-mouse-fix";

// MouseEvent.button (the button that changed) alongside the matching bit in
// MouseEvent.buttons (the buttons currently held). They are not the same numbering:
// middle is button 1 but bit 4, right is button 2 but bit 2.
const BUTTONS = [
	{ button: 0, mask: 1, name: "MouseLeft" },
	{ button: 1, mask: 4, name: "MouseMiddle" },
	{ button: 2, mask: 2, name: "MouseRight" },
];

const PANIC_BINDING = "StuckMouseRelease";
const NAME_KEY = "mods|uolkxStuckMouseFix|name";
const PANIC_KEY = "mods|uolkxStuckMouseFix|releaseDisplayName";

function safe(fn, fallback = null) {
	try {
		return fn();
	} catch (e) {
		return fallback;
	}
}

// Settings are cached rather than read through `api.settings.get` at the point of
// use: every call there rebuilds and clamps the whole settings object, and the
// mousemove path would do that hundreds of times a second for no reason.
const config = {
	enabled: true,
	releaseOnLeave: true,
	notify: true,
	logEvents: false,
};

function refreshConfig() {
	for (const name of Object.keys(config)) {
		const value = safe(() => api.settings.get(name));
		if (typeof value === "boolean") config[name] = value;
	}
}

safe(() => api.settings.onChange(refreshConfig));
refreshConfig();

// =================== STATE ===================

// Buttons we have seen pressed and have not yet seen released by the game. This
// mirrors what the game believes, not what the hardware is doing: an entry is
// dropped the moment a release reaches `document.body`, because that is the exact
// point at which the game's own key state gets updated.
const pending = new Map();

let fixCount = 0;
let announced = false;

function byButton(button) {
	for (const entry of BUTTONS) if (entry.button === button) return entry;
	return null;
}

function log(...args) {
	if (config.logEvents) console.log(`[${MOD_ID}]`, ...args);
}

function describe(e) {
	const target = e && e.target;
	const tag = target && target.tagName ? target.tagName.toLowerCase() : "?";
	return `button=${e.button} buttons=${e.buttons} target=${tag} ctrl=${!!e.ctrlKey} trusted=${!!e.isTrusted}`;
}

// =================== THE FIX ===================

// Replays the release the game missed. `buttons: 0` is deliberate - the event
// describes a state where nothing is held any more - and the last known cursor
// position is reused so any consumer reading coordinates off the event sees a sane
// value rather than 0,0.
function releaseButton(button, reason) {
	const held = pending.get(button);
	if (!held) return false;
	pending.delete(button);

	const entry = byButton(button);
	const dispatched = safe(() => {
		document.body.dispatchEvent(
			new MouseEvent("mouseup", {
				button,
				buttons: 0,
				bubbles: true,
				cancelable: true,
				view: window,
				clientX: held.x,
				clientY: held.y,
			}),
		);
		return true;
	}, false);

	if (!dispatched) {
		console.warn(`[${MOD_ID}] could not dispatch the replacement mouseup for ${entry ? entry.name : button}`);
		return false;
	}

	fixCount++;
	const heldMs = Math.round(performance.now() - held.at);
	console.log(`[${MOD_ID}] released ${entry ? entry.name : button} after ${heldMs}ms - ${reason}`);

	if (!announced && config.notify) {
		announced = true;
		safe(() => api.ui.toast(`Released a stuck ${entry ? entry.name : "mouse button"}`));
	}
	return true;
}

function releaseAll(reason) {
	for (const entry of BUTTONS) releaseButton(entry.button, reason);
}

// Releases every button the game still thinks is held but that is absent from a
// `buttons` bitmask we just saw. This is the workhorse: it does not care why the
// release went missing, only that the hardware disagrees with the game.
function reconcile(bits, reason) {
	if (pending.size === 0) return; // the common case, on every mousemove
	for (const entry of BUTTONS) {
		if (pending.has(entry.button) && (bits & entry.mask) === 0) {
			releaseButton(entry.button, reason);
		}
	}
}

// =================== LISTENERS ===================

// Everything runs in the capture phase on `window` so that an overlay calling
// stopPropagation cannot hide an event from this mod the way it can hide one from
// the game's body-level handler. Synthetic events are skipped via `isTrusted`,
// otherwise the replacement mouseup would feed back into this logic.

function onDown(e) {
	log("down", describe(e));
	if (!config.enabled || !e.isTrusted) return;
	if (!byButton(e.button)) return;

	pending.set(e.button, { x: e.clientX, y: e.clientY, at: performance.now() });
}

// A release that made it all the way to `document.body` is a release the game
// handled itself, so there is nothing left to repair.
function onBodyUp(e) {
	if (!e.isTrusted) return;
	if (pending.delete(e.button)) log("up delivered to body", describe(e));
}

// Every event that reports a release. `mouseup` is the one the game listens to;
// `pointerup` and `auxclick` are here because a platform that withholds one does
// not necessarily withhold the others, and whichever arrives first wins.
function onUp(e) {
	log(e.type, describe(e));
	if (!config.enabled || !e.isTrusted) return;

	// The event is still propagating; whether it reaches the body handler is only
	// knowable once it has finished. `buttons` is captured now because the timeout
	// runs after the event object has been recycled.
	const bits = e.buttons;
	const reason = `release seen as ${e.type} but never reached document.body`;
	setTimeout(() => {
		if (!config.enabled) return;
		reconcile(bits, reason);
	}, 0);
}

// Any pointer movement carries the authoritative held-button bitmask, so a button
// that got stuck while the cursor was elsewhere is cleared on the first twitch of
// the mouse rather than lingering until the next click.
function onMove(e) {
	if (!config.enabled || !e.isTrusted) return;
	reconcile(e.buttons, "button reported up by the pointer state");
}

// Vanilla releases MouseLeft when the cursor leaves the window and forgets the
// other two. Matching that behaviour for all three is the direct fix for hole 1.
function onLeave(e) {
	if (!config.enabled || !e.isTrusted) return;
	if (!config.releaseOnLeave) return;
	if (e.target !== document.body && e.target !== document.documentElement) return;
	if (pending.size > 0) releaseAll("cursor left the window while held");
}

function onCancel(e) {
	if (!config.enabled || !e.isTrusted) return;
	releaseAll("pointer capture cancelled");
}

// The game already resets every key when the window loses focus, so there is
// nothing to replay - but the record has to be dropped, or the next reconcile
// would dispatch a release for a button the game has long since forgotten.
function onBlur() {
	if (pending.size > 0) log("focus lost, dropping", pending.size, "held button(s)");
	pending.clear();
}

window.addEventListener("mousedown", onDown, true);
window.addEventListener("mouseup", onUp, true);
window.addEventListener("pointerup", onUp, true);
window.addEventListener("auxclick", onUp, true);
window.addEventListener("mousemove", onMove, true);
window.addEventListener("mouseover", onMove, true);
// Never a release - logged only, because knowing whether the context menu fired
// at all is what tells the press-time workaround above from a platform quirk.
window.addEventListener("contextmenu", (e) => log("contextmenu", describe(e)), true);
window.addEventListener("pointercancel", onCancel, true);
window.addEventListener("blur", onBlur);
document.addEventListener("dragend", onCancel, true);
document.addEventListener("mouseleave", onLeave, true);
document.body.addEventListener("mouseup", onBodyUp);
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState !== "visible") onBlur();
});

// =================== PANIC KEY ===================

safe(() =>
	api.i18n.register("en", {
		[NAME_KEY]: "Stuck Mouse Button Fix",
		[PANIC_KEY]: "Force-release mouse buttons",
	}),
);

// A manual way out for anything the automatic paths cannot see - a button released
// outside the window that the cursor never returns to, say. Unlike the automatic
// release this ignores `pending`, because the point of a panic key is to work when
// this mod's own bookkeeping is the thing that went wrong.
try {
	api.input.registerBinding(PANIC_BINDING, ["F8"], {
		displayNameKey: PANIC_KEY,
		category: NAME_KEY,
		handlers: {
			down: () => {
				if (!config.enabled) return;
				const now = performance.now();
				for (const entry of BUTTONS) {
					if (!pending.has(entry.button)) pending.set(entry.button, { x: 0, y: 0, at: now });
					releaseButton(entry.button, "panic key");
				}
				safe(() => api.ui.toast("All mouse buttons released"));
			},
		},
	});
} catch (e) {
	console.error(`[${MOD_ID}] could not register the panic binding`, e);
}

// =================== DIAGNOSTICS ===================

// Reachable from the developer console. The fix is aimed at holes found by reading
// the game's input code, and the trigger on any given machine may well be a third
// one - this is how that gets confirmed without another build.
safe(() => {
	window.__uolkxStuckMouseFix = {
		get pending() {
			return Array.from(pending.keys()).map((b) => {
				const entry = byButton(b);
				return entry ? entry.name : b;
			});
		},
		get fixes() {
			return fixCount;
		},
		release: () => releaseAll("manual console call"),
	};
});

console.log(`[${MOD_ID}] loaded, watching ${BUTTONS.length} mouse buttons`);
