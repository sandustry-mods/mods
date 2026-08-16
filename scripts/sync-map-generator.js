"use strict";

// Splices docs/map-studio/generator.js into the Map Studio mod entry, verbatim.
//
// A mod entry is compiled with `new Function` and cannot import anything, so
// the browser editor and the in-game panel cannot share a file at runtime -
// they have to share it at rest. This copies the canonical generator between
// the markers in mods/map-studio/main.js, and `npm run test:map-studio` fails
// when the two drift apart.
//
// Why bother: a share code carries only a seed and a few numbers. Two
// generators that disagree by one constant would open different worlds from
// the same code, and nothing in either program would look broken.
//
//   node scripts/sync-map-generator.js          rewrite the mod copy
//   node scripts/sync-map-generator.js --check  exit 1 if it is out of date

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SOURCE = path.join(ROOT, "docs", "map-studio", "generator.js");
const TARGET = path.join(ROOT, "mods", "map-studio", "main.js");

const BEGIN = "// --- generator.js begin (verbatim; do not edit here, edit docs/map-studio/generator.js) ---";
const END = "// --- generator.js end ---";

function splice(entry, generator) {
	const start = entry.indexOf(BEGIN);
	const end = entry.indexOf(END);
	if (start < 0 || end < 0 || end < start) {
		throw new Error(`Could not find the generator markers in ${path.relative(ROOT, TARGET)}`);
	}
	const head = entry.slice(0, start + BEGIN.length);
	const tail = entry.slice(end);
	return `${head}\n${generator.trimEnd()}\n${tail}`;
}

function main() {
	const check = process.argv.includes("--check");
	const generator = fs.readFileSync(SOURCE, "utf8");
	const entry = fs.readFileSync(TARGET, "utf8");
	const next = splice(entry, generator);

	if (next === entry) {
		console.log("map-studio: mod copy is in step with docs/map-studio/generator.js");
		return;
	}

	if (check) {
		console.error("map-studio: the mod's embedded generator is OUT OF DATE.");
		console.error("Run: node scripts/sync-map-generator.js");
		process.exit(1);
	}

	fs.writeFileSync(TARGET, next);
	console.log(`map-studio: spliced ${generator.length} bytes of generator into the mod entry`);
}

if (require.main === module) {
	try {
		main();
	} catch (error) {
		console.error("\n" + error.message);
		process.exit(1);
	}
}

module.exports = { splice, SOURCE, TARGET, BEGIN, END };
