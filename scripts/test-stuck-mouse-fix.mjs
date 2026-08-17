// Tests for stuck-mouse-fix against a replica of the game's own input handling.
//
// The replica is transcribed from `dist/js/bundle.js` 0.5.2 - the canvas mousedown
// listener, the body mouseup listener, the body mouseleave listener and the
// per-frame pump that walks Down -> Pressed -> Released -> Up. That is the whole
// mechanism the mod repairs, so the tests can assert the thing that actually
// matters: whether the vacuum would still be spraying.
//
//   npm run test:stuck-mouse-fix
//
// Each case runs twice - once on the bare replica, to prove the bug is real, and
// once with the mod loaded. A fix nobody needed is worth knowing about too.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = readFileSync(path.join(HERE, "..", "mods", "stuck-mouse-fix", "main.js"), "utf8");

// =================== FAKE DOM ===================

class FakeNode {
	constructor(tagName, parentNode) {
		this.tagName = tagName;
		this.parentNode = parentNode || null;
		this.captureListeners = new Map();
		this.bubbleListeners = new Map();
	}

	addEventListener(type, fn, options) {
		const capture = options === true || (options && options.capture === true);
		const target = capture ? this.captureListeners : this.bubbleListeners;
		if (!target.has(type)) target.set(type, []);
		target.get(type).push(fn);
	}

	removeEventListener(type, fn, options) {
		const capture = options === true || (options && options.capture === true);
		const target = capture ? this.captureListeners : this.bubbleListeners;
		const list = target.get(type);
		if (!list) return;
		const at = list.indexOf(fn);
		if (at >= 0) list.splice(at, 1);
	}

	dispatchEvent(event) {
		dispatch(event, this);
		return true;
	}
}

class FakeMouseEvent {
	constructor(type, init = {}) {
		this.type = type;
		this.button = init.button || 0;
		this.buttons = init.buttons || 0;
		this.clientX = init.clientX || 0;
		this.clientY = init.clientY || 0;
		this.ctrlKey = !!init.ctrlKey;
		this.bubbles = !!init.bubbles;
		this.target = null;
		// Matches the DOM: only the user agent produces trusted events, so anything
		// built through the constructor - including the mod's replacement mouseup -
		// is untrusted.
		this.isTrusted = false;
		this.stopped = false;
		this.defaultPrevented = false;
	}

	stopPropagation() {
		this.stopped = true;
	}

	preventDefault() {
		this.defaultPrevented = true;
	}
}

function dispatch(event, target) {
	event.target = target;
	const upward = [];
	for (let node = target; node; node = node.parentNode) upward.push(node);

	for (const node of upward.slice().reverse()) {
		if (event.stopped) return;
		for (const fn of node.captureListeners.get(event.type) || []) fn.call(node, event);
	}
	for (const node of upward) {
		if (event.stopped) return;
		for (const fn of node.bubbleListeners.get(event.type) || []) fn.call(node, event);
		// A non-bubbling event is only delivered to the target itself.
		if (!event.bubbles) return;
	}
}

// =================== GAME REPLICA ===================

const KeyState = { Up: 1, Down: 2, Pressed: 3, Released: 4, All: 5 };
const KEY_NAME = { 0: "MouseLeft", 1: "MouseMiddle", 2: "MouseRight" };

function createWorld() {
	const win = new FakeNode(undefined, null);
	const doc = new FakeNode("#document", win);
	const html = new FakeNode("html", doc);
	const body = new FakeNode("body", html);
	const canvas = new FakeNode("canvas", body);
	const overlay = new FakeNode("div", body);

	doc.body = body;
	doc.documentElement = html;
	doc.visibilityState = "visible";
	win.document = doc;

	const game = {
		keys: { MouseLeft: KeyState.Up, MouseMiddle: KeyState.Up, MouseRight: KeyState.Up },
		mouse: { pressed: false, clicked: false, released: false },
	};

	// mousedown is registered on the canvas...
	canvas.addEventListener("mousedown", (e) => {
		if (e.button === 0) game.mouse.pressed = game.mouse.clicked = true;
		const key = KEY_NAME[e.button];
		if (key) {
			const state = game.keys[key];
			if (state !== KeyState.Down && state !== KeyState.Pressed) game.keys[key] = KeyState.Down;
		}
	});

	// ...and mouseup on the body, which is the asymmetry the mod exists for.
	body.addEventListener("mouseup", (e) => {
		if (e.button === 0) {
			if (!game.mouse.pressed) return;
			game.mouse.pressed = false;
			game.mouse.released = true;
		}
		const key = KEY_NAME[e.button];
		if (key) {
			const state = game.keys[key];
			game.keys[key] =
				state === KeyState.Pressed ? KeyState.Released : state === KeyState.Down ? KeyState.All : KeyState.Up;
		}
	});

	// Vanilla resets MouseLeft by name here and never mentions the other two.
	body.addEventListener("mouseleave", () => {
		if (!game.mouse.pressed) return;
		game.mouse.pressed = false;
		game.mouse.released = true;
		const state = game.keys.MouseLeft;
		game.keys.MouseLeft =
			state === KeyState.Pressed ? KeyState.Released : state === KeyState.Down ? KeyState.All : KeyState.Up;
	});

	// One frame of the game's binding pump.
	game.tick = () => {
		for (const key of Object.keys(game.keys)) {
			const state = game.keys[key];
			if (state === KeyState.Down) game.keys[key] = KeyState.Pressed;
			else if (state === KeyState.Released || state === KeyState.All) game.keys[key] = KeyState.Up;
		}
	};

	// What the vacuum asks every frame before spraying.
	game.isHeld = (button) => {
		const state = game.keys[KEY_NAME[button]];
		return state === KeyState.Down || state === KeyState.Pressed;
	};

	// The mod resolves `window` / `document` / `MouseEvent` off the global scope
	// every time a listener fires, exactly as it does in the renderer, so these stay
	// installed for the lifetime of the case rather than only across the load.
	globalThis.window = win;
	globalThis.document = doc;
	globalThis.MouseEvent = FakeMouseEvent;

	return { win, doc, body, canvas, overlay, game };
}

function fire(target, type, init) {
	const event = new FakeMouseEvent(type, init);
	event.isTrusted = true; // hardware, as opposed to the mod's replacement
	dispatch(event, target);
	return event;
}

// Lets every setTimeout(0) the mod scheduled run, then advances two frames so a
// released key has walked all the way back to Up.
async function settle(game, frames = 2) {
	await new Promise((resolve) => setTimeout(resolve, 0));
	for (let i = 0; i < frames; i++) game.tick();
}

// =================== MOD LOADING ===================

async function loadMod(world, settings = {}) {
	const values = {
		enabled: true,
		releaseOnLeave: true,
		notify: true,
		logEvents: false,
		...settings,
	};
	const api = {
		settings: {
			get: (name) => values[name],
			getAll: () => ({ ...values }),
			onChange: () => () => {},
		},
		i18n: { register: () => {} },
		input: { registerBinding: () => {} },
		ui: { toast: () => {} },
	};

	// The same wrapper the game compiles entries with.
	const run = new Function(
		"__sandkit",
		`"use strict"; const sandkit = __sandkit; return (async () => {${ENTRY}\n})()`,
	);
	await run({ api });
	return world.win.__uolkxStuckMouseFix;
}

// =================== CASES ===================

const results = [];

function check(name, condition, detail) {
	results.push({ name, ok: !!condition, detail });
}

// A press and a clean release: nothing to repair, and nothing broken by trying.
async function caseNormalRelease() {
	const world = createWorld();
	const probe = await loadMod(world);

	fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
	world.game.tick();
	check("normal: held after press", world.game.isHeld(2));

	fire(world.canvas, "mouseup", { button: 2, buttons: 0, bubbles: true });
	await settle(world.game);
	check("normal: released", !world.game.isHeld(2));
	check("normal: no repair needed", probe.fixes === 0, `fixes=${probe.fixes}`);
}

// An overlay that calls stopPropagation on mouseup keeps the release from ever
// reaching the body listener.
async function caseSwallowedRelease() {
	for (const withMod of [false, true]) {
		const world = createWorld();
		world.overlay.addEventListener("mouseup", (e) => e.stopPropagation());
		const probe = withMod ? await loadMod(world) : null;

		fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
		world.game.tick();
		fire(world.overlay, "mouseup", { button: 2, buttons: 0, bubbles: true });
		await settle(world.game);

		if (withMod) {
			check("swallowed release: fixed by the mod", !world.game.isHeld(2));
			check("swallowed release: counted", probe.fixes === 1, `fixes=${probe.fixes}`);
		} else {
			check("swallowed release: stuck without the mod", world.game.isHeld(2));
		}
	}
}

// Cursor leaves the window with the right button down. Vanilla releases only the
// left button, so the right one is held for good.
async function caseCursorLeaves() {
	for (const withMod of [false, true]) {
		const world = createWorld();
		if (withMod) await loadMod(world);

		fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
		world.game.tick();
		fire(world.body, "mouseleave", { button: 0, buttons: 2, bubbles: false });
		await settle(world.game);

		check(
			`cursor leaves: ${withMod ? "fixed by the mod" : "stuck without the mod"}`,
			withMod ? !world.game.isHeld(2) : world.game.isHeld(2),
		);
	}
}

// The release arrives under a different button number than the press - the shape
// of macOS secondary-click emulation. The body handler runs, but it updates the
// wrong key, so the right button stays held.
async function caseButtonNumberDesync() {
	for (const withMod of [false, true]) {
		const world = createWorld();
		if (withMod) await loadMod(world);

		fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
		world.game.tick();
		fire(world.body, "mouseup", { button: 0, buttons: 0, bubbles: true });
		await settle(world.game);

		check(
			`button desync: ${withMod ? "fixed by the mod" : "stuck without the mod"}`,
			withMod ? !world.game.isHeld(2) : world.game.isHeld(2),
		);
	}
}

// The release happened outside the window and no event was delivered at all. The
// first movement back over the window reports buttons=0 and clears it.
async function caseClearedOnReturn() {
	const world = createWorld();
	await loadMod(world, { releaseOnLeave: false });

	fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
	world.game.tick();
	fire(world.body, "mouseleave", { button: 0, buttons: 2, bubbles: false });
	await settle(world.game);
	check("outside release: still held while the cursor is away", world.game.isHeld(2));

	fire(world.canvas, "mousemove", { button: 0, buttons: 0, bubbles: true });
	await settle(world.game);
	check("outside release: cleared when the cursor returns", !world.game.isHeld(2));
}

// A genuine hold must survive. Moving the mouse with the button down reports the
// button in the bitmask, and nothing may be released.
async function caseGenuineHold() {
	const world = createWorld();
	const probe = await loadMod(world);

	fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
	world.game.tick();
	for (let i = 0; i < 10; i++) {
		fire(world.canvas, "mousemove", { button: 0, buttons: 2, bubbles: true });
		world.game.tick();
	}
	await new Promise((resolve) => setTimeout(resolve, 0));

	check("genuine hold: still held", world.game.isHeld(2));
	check("genuine hold: untouched", probe.fixes === 0, `fixes=${probe.fixes}`);
}

// Turning the mod off has to leave the game exactly as it found it.
async function caseDisabled() {
	const world = createWorld();
	world.overlay.addEventListener("mouseup", (e) => e.stopPropagation());
	const probe = await loadMod(world, { enabled: false });

	fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
	world.game.tick();
	fire(world.overlay, "mouseup", { button: 2, buttons: 0, bubbles: true });
	await settle(world.game);

	check("disabled: does not interfere", world.game.isHeld(2));
	check("disabled: no repairs", probe.fixes === 0, `fixes=${probe.fixes}`);
}

// The left button is stuck the same way, and the replacement release has to clear
// it through the same path despite the extra `mouse.pressed` guard vanilla puts in
// front of button 0.
async function caseLeftButton() {
	const world = createWorld();
	world.overlay.addEventListener("mouseup", (e) => e.stopPropagation());
	await loadMod(world);

	fire(world.canvas, "mousedown", { button: 0, buttons: 1, bubbles: true });
	world.game.tick();
	fire(world.overlay, "mouseup", { button: 0, buttons: 0, bubbles: true });
	await settle(world.game);

	check("left button: released", !world.game.isHeld(0));
	check("left button: press flag cleared", world.game.mouse.pressed === false);
}

// The confirmed macOS case: the right button produces a press and no release of
// any kind. Vanilla holds it until the next mousemove reports the button state,
// and until then the vacuum is still spraying.
async function caseMacOsNoRelease() {
	for (const withMod of [false, true]) {
		const world = createWorld();
		if (withMod) await loadMod(world);

		fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
		world.game.tick();
		// Nothing at all arrives for the release. The player sits still.
		await settle(world.game);
		check(
			`macOS silent release: still held before any movement (${withMod ? "with" : "without"} the mod)`,
			world.game.isHeld(2),
		);

		fire(world.canvas, "mousemove", { button: 0, buttons: 0, bubbles: true });
		await settle(world.game);
		check(
			`macOS silent release: ${withMod ? "cleared on the first movement" : "still stuck without the mod"}`,
			withMod ? !world.game.isHeld(2) : world.game.isHeld(2),
		);
	}
}

// If the platform withholds `mouseup` but still sends `pointerup`, the button has
// to clear on that alone - no movement required.
async function casePointerUpOnly() {
	const world = createWorld();
	await loadMod(world);

	fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
	world.game.tick();
	fire(world.canvas, "pointerup", { button: 2, buttons: 0, bubbles: true });
	await settle(world.game);

	check("pointerup only: released without any movement", !world.game.isHeld(2));
}

// Same again for auxclick, which is the other release-shaped event a platform may
// send for a non-primary button.
async function caseAuxClickOnly() {
	const world = createWorld();
	await loadMod(world);

	fire(world.canvas, "mousedown", { button: 2, buttons: 2, bubbles: true });
	world.game.tick();
	fire(world.canvas, "auxclick", { button: 2, buttons: 0, bubbles: true });
	await settle(world.game);

	check("auxclick only: released without any movement", !world.game.isHeld(2));
}

const CASES = [
	caseNormalRelease,
	caseSwallowedRelease,
	caseCursorLeaves,
	caseButtonNumberDesync,
	caseClearedOnReturn,
	caseGenuineHold,
	caseDisabled,
	caseLeftButton,
	caseMacOsNoRelease,
	casePointerUpOnly,
	caseAuxClickOnly,
];

for (const run of CASES) await run();

let failed = 0;
for (const result of results) {
	if (!result.ok) failed++;
	const mark = result.ok ? "ok  " : "FAIL";
	console.log(`  ${mark} ${result.name}${result.detail ? `  (${result.detail})` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed > 0 ? 1 : 0);
