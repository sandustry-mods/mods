"use strict";

// Validates every mod in mods/ the way the game itself would, without starting
// the game.
//
// The game's own loader is plain CommonJS inside app.asar, so it can be pulled
// out and called directly: loadCandidate parses the manifest and reads the
// entries, validatePreview checks the Workshop image, and compiling each entry
// through the same `new Function` wrapper the runtime uses catches the syntax
// errors that otherwise fail silently at load.
//
//   node scripts/validate.js            all mods
//   node scripts/validate.js flow-meter one mod

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const WORK = path.join(ROOT, ".loader");

// Both trees hold real mods as far as the loader is concerned. examples/ is kept
// out of mods/ so that sync.js never pushes it into the game folder, but it is
// held to exactly the same standard - an example that does not load is worse
// than no example.
const ROOTS = [path.join(ROOT, "mods"), path.join(ROOT, "examples")];

const LOADER_FILES = ["workshop-mods.js", "local-mod-publisher.js"];

function candidateRoots() {
	const home = os.homedir();
	if (process.platform === "darwin") {
		return [
			path.join(home, "Library/Application Support/Steam/steamapps/common/Sandustry/Sandustry.app/Contents/Resources"),
			"/Applications/Sandustry.app/Contents/Resources",
		];
	}
	if (process.platform === "win32") {
		const pf = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
		return [path.join(pf, "Steam/steamapps/common/Sandustry/resources")];
	}
	return [
		path.join(home, ".steam/steam/steamapps/common/Sandustry/resources"),
		path.join(home, ".local/share/Steam/steamapps/common/Sandustry/resources"),
	];
}

function findAsar() {
	const roots = process.env.SANDUSTRY_RESOURCES
		? [process.env.SANDUSTRY_RESOURCES, ...candidateRoots()]
		: candidateRoots();
	for (const root of roots) {
		const asar = path.join(root, "app.asar");
		if (fs.existsSync(asar)) return asar;
	}
	throw new Error(
		"Could not find the game's app.asar. Set SANDUSTRY_RESOURCES to the folder that contains it."
	);
}

function ensureLoader() {
	const have = LOADER_FILES.every((f) => fs.existsSync(path.join(WORK, f)));
	if (have) return;
	const asar = findAsar();
	fs.mkdirSync(WORK, { recursive: true });
	for (const file of LOADER_FILES) {
		execFileSync(process.platform === "win32" ? "npx.cmd" : "npx", ["--yes", "@electron/asar", "extract-file", asar, file], {
			cwd: WORK,
			stdio: ["ignore", "ignore", "pipe"],
		});
	}
}

function validate(folder, loader, publisher) {
	const name = path.basename(folder);
	const problems = [];
	let manifest = null;

	// Manifest + entry sources, exactly as the game reads them.
	let record;
	try {
		const result = loader.loadCandidate(fs, { itemId: null, folder, discoveredVia: ["local"] });
		for (const d of result.diagnostics || []) {
			problems.push(`${d.code || "diagnostic"}: ${d.message || JSON.stringify(d)}`);
		}
		record = result.record;
		if (!record) problems.push("the loader returned no record - the mod would not load");
		else manifest = record.manifest;
	} catch (error) {
		problems.push("loadCandidate threw: " + error.message);
	}

	// preview.png is required before a mod can be uploaded to the Workshop.
	const preview = publisher.validatePreview(folder, fs);
	if (!preview.ok) problems.push(`preview: ${preview.code || preview.reason || "invalid"}`);

	// Entries are compiled with `new Function`, not as modules. An import or
	// export here throws and the entry silently never runs.
	if (record) {
		for (const [field, source] of [["entry", record.entrySource], ["workerEntry", record.workerSource]]) {
			if (!source) continue;
			try {
				new Function("__sandkit", `"use strict";\nconst sandkit = __sandkit;\nreturn (async () => {\n${source}\n})();`);
			} catch (error) {
				problems.push(`${field} does not compile: ${error.message}`);
			}
		}
	}

	// A mod only appears in Options -> Mods if it declares settings, and the
	// shared convention is that the first one switches the mod off.
	if (manifest) {
		const schema = manifest.configSchema || {};
		const fields = Object.keys(schema);
		if (fields.length === 0) problems.push("no configSchema - the mod will not appear in Options > Mods");
		else if (fields[0] !== "enabled") problems.push(`first setting is "${fields[0]}", expected "enabled"`);
	}

	return { name, manifest, problems, published: fs.existsSync(path.join(folder, "workshop.json")) };
}

function main() {
	ensureLoader();
	const loader = require(path.join(WORK, "workshop-mods.js"));
	const publisher = require(path.join(WORK, "local-mod-publisher.js"));

	const only = process.argv[2];
	const targets = [];
	for (const root of ROOTS) {
		if (!fs.existsSync(root)) continue;
		for (const name of fs.readdirSync(root).sort()) {
			const folder = path.join(root, name);
			if (!fs.statSync(folder).isDirectory()) continue;
			if (only && name !== only) continue;
			targets.push({ name, folder, group: path.basename(root) });
		}
	}

	if (targets.length === 0) {
		console.error(only ? `No mod named "${only}".` : "No mods found.");
		process.exit(1);
	}

	let failed = 0;
	let group = null;
	for (const target of targets) {
		if (target.group !== group) {
			group = target.group;
			console.log(`\n${group}/`);
		}
		const r = validate(target.folder, loader, publisher);
		const version = r.manifest ? `v${r.manifest.version}` : "";
		const mark = r.problems.length === 0 ? "ok  " : "FAIL";
		console.log(`  ${mark} ${r.name.padEnd(20)} ${version.padEnd(9)}${r.published ? "workshop" : "local"}`);
		for (const p of r.problems) console.log(`         ${p}`);
		if (r.problems.length) failed++;
	}

	console.log(`\n${targets.length - failed}/${targets.length} passed`);
	if (failed) process.exit(1);
}

if (require.main === module) {
	try {
		main();
	} catch (error) {
		console.error("\n" + error.message);
		process.exit(1);
	}
}
