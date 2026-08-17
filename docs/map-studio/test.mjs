// Map Studio generator tests.
//
//   npm run test:map-studio
//
// Two jobs. First, the mod entry carries a verbatim copy of generator.js
// because a mod entry cannot import a file, and this checks the copy is still
// identical AND still behaves identically when executed - a share code carries
// only a seed and a few numbers, so a single constant out of step would open a
// different world in the game than the one the editor drew.
//
// Second, the usual: does the generator produce worlds a player can actually
// land in.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import crypto from "node:crypto";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "..");

const Gen = require(path.join(here, "generator.js"));
const { splice, SOURCE, TARGET, BEGIN, END } = require(path.join(root, "scripts", "sync-map-generator.js"));

let failures = 0;
let checks = 0;

function ok(condition, label, detail) {
	checks++;
	if (condition) {
		console.log(`ok   ${label}`);
		return;
	}
	failures++;
	console.log(`FAIL ${label}${detail ? `\n       ${detail}` : ""}`);
}

// --- 1. the mod's embedded copy is in step -------------------------------

const generatorSource = readFileSync(SOURCE, "utf8");
const entrySource = readFileSync(TARGET, "utf8");
ok(
	splice(entrySource, generatorSource) === entrySource,
	"the mod's embedded generator matches docs/map-studio/generator.js",
	"run: node scripts/sync-map-generator.js",
);

// --- 2. the embedded copy behaves identically ----------------------------

// Pull the marked region out of the entry and execute it exactly as the game
// does - it publishes itself on the global object, which is how the mod entry
// picks it up. This proves the copy runs, not merely that the text matches.
const begin = entrySource.indexOf(BEGIN) + BEGIN.length;
const end = entrySource.indexOf(END);
const embedded = entrySource.slice(begin, end);
const previous = globalThis.MapStudioGen;
new Function(embedded)();
const Embedded = globalThis.MapStudioGen;
globalThis.MapStudioGen = previous;

ok(!!Embedded, "the embedded generator loads on its own");

const CASES = [
	{ seed: "hello", params: { width: 1024, height: 1024 } },
	{ seed: "второй сид", params: { width: 1024, height: 1024, biome: "frozen", caves: 0.8, caveStyle: 0.1 } },
	{ seed: "3", params: { width: 1024, height: 1024, biome: "volcanic", ore: 1, water: 0.5, relief: 160, soil: 0.06 } },
];

function digest(result) {
	return crypto.createHash("sha1").update(Buffer.from(result.data.buffer, 0, result.data.length)).digest("hex");
}

for (const testCase of CASES) {
	const mine = Gen.generate(testCase.params, testCase.seed);
	const theirs = Embedded.generate(testCase.params, testCase.seed);
	ok(
		digest(mine) === digest(theirs),
		`identical output for seed "${testCase.seed}"`,
		`${digest(mine)} vs ${digest(theirs)}`,
	);
}

// --- 3. the same seed twice is the same world ----------------------------

const first = Gen.generate({ width: 1024, height: 1024 }, "repeat-me");
const second = Gen.generate({ width: 1024, height: 1024 }, "repeat-me");
ok(digest(first) === digest(second), "the same seed generates the same world twice");

const other = Gen.generate({ width: 1024, height: 1024 }, "repeat-me-not");
ok(digest(first) !== digest(other), "a different seed generates a different world");

// --- 4. every world is playable ------------------------------------------

for (const testCase of CASES) {
	const result = Gen.generate(testCase.params, testCase.seed);
    const report = Gen.inspect(result.data, result.width, result.height);
	ok(report.problems.length === 0, `seed "${testCase.seed}" produces a playable world`, report.problems.join(" / "));
	ok(report.unknown === 0, `seed "${testCase.seed}" uses only colours the game knows`, `${report.unknown} stray pixels`);
}

// A world at the smallest size still has to keep the spawn cell clear, which is
// the constraint most likely to break when the surface maths changes.
const small = Gen.generate({ width: 1024, height: 1024, relief: 200 }, "tall-relief");
const smallReport = Gen.inspect(small.data, small.width, small.height);
ok(smallReport.spawnClear, "maximum relief on the smallest map still leaves the spawn cell open");
ok(smallReport.groundBelow > Gen.SPAWN_CELL_Y, "there is ground under the spawn point");

// --- 5. share codes ------------------------------------------------------

const params = Gen.normalise({ width: 2048, height: 2048, biome: "volcanic", relief: 145, caves: 0.35, caveStyle: 0.8, ore: 0.9, water: 0.4, soil: 0.05 });
const code = Gen.encodeShare(params, "seed with ~ tilde");
const decoded = Gen.decodeShare(code);
ok(!!decoded, "a share code decodes");
ok(decoded && decoded.seed === "seed with ~ tilde", "the seed survives a separator character in it");
ok(decoded && JSON.stringify(decoded.params) === JSON.stringify(params), "every parameter survives the round trip");
ok(Gen.decodeShare("nonsense") === null, "junk is rejected rather than half-read");

// A code from the editor has to rebuild the identical world in the game.
const fromCode = Embedded.generate(decoded.params, decoded.seed);
const direct = Gen.generate(params, "seed with ~ tilde");
ok(digest(fromCode) === digest(direct), "a share code rebuilds the identical world on the other side");

// --- 6. clamping ---------------------------------------------------------

const clamped = Gen.normalise({ width: 99999, height: -5, biome: "nonsense", relief: 9999, caves: 5, water: -1, soil: 0 });
ok(clamped.width === 3840 && clamped.height === 512, "sizes are clamped to what the game accepts");
ok(clamped.biome === "temperate", "an unknown biome falls back instead of throwing");
ok(clamped.caves <= 1 && clamped.water >= 0 && clamped.soil >= 0.01, "sliders are clamped");
ok(clamped.width % 64 === 0, "sizes stay on whole chunks");

// --- 7. the exported file name -------------------------------------------

// The game loads a map by opening `<id>.custommap` (custom-map-load in
// electron-main.js takes an id and builds the path from it), while the map
// browser lists whatever it finds by reading each file's metadata line. Name the
// download after the map instead of its id and it appears in the list and then
// refuses to open - so this is checked as text, the same way the generator copy
// is, because nothing else would catch it until someone tried to play.
const editor = readFileSync(new URL("./index.html", import.meta.url), "utf8");
ok(
	/a\.download\s*=\s*payload\.id\s*\+\s*"\.custommap"/.test(editor),
	"the exported file is named after the map id, which is how the game finds it",
);

console.log(`\n${failures === 0 ? "all passing" : failures + " of " + checks + " checks failed"}`);
process.exit(failures === 0 ? 0 : 1);
