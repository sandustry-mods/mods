"use strict";

// Syncs mods/ with the folder the game reads.
//
// Why not a symlink: the game's loader checks that modinfo.json sits inside the
// mod folder by comparing the folder path *as given* against a realpath'd
// manifest path (workshop-mods.js, the isPathInside call behind
// 'manifest_outside_folder'). Through a symlinked mods directory those two never
// agree, and every mod is rejected. Its preview check realpaths both sides and
// works fine, so the two containment checks disagree with each other. Until that
// is fixed, copying is the only option.
//
//   node scripts/sync.js              what differs, in both directions
//   node scripts/sync.js --to-game    repository  ->  game folder
//   node scripts/sync.js --from-game  game folder ->  repository

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const ROOT = path.join(__dirname, "..");
const REPO_MODS = path.join(ROOT, "mods");

// Files the game writes that must survive a sync in either direction.
const GAME_OWNED = new Set(["workshop.json"]);

function gameModsDir() {
	if (process.env.SANDUSTRY_MODS) return process.env.SANDUSTRY_MODS;
	const home = os.homedir();
	if (process.platform === "win32") {
		return path.join(process.env.APPDATA || path.join(home, "AppData/Roaming"), "sandustry", "mods");
	}
	if (process.platform === "darwin") {
		return path.join(home, "Library/Application Support/sandustry/mods");
	}
	return path.join(home, ".config/sandustry/mods");
}

const hash = (file) => crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");

/** Every file under dir, relative-path -> hash. Only mod folders are considered. */
function scan(dir) {
	const out = new Map();
	if (!fs.existsSync(dir)) return out;
	for (const folder of fs.readdirSync(dir)) {
		const full = path.join(dir, folder);
		let stat;
		try {
			stat = fs.statSync(full);
		} catch {
			continue;
		}
		// A mod is a directory with a manifest. Anything else at this level -
		// notes, stray files - is not ours to move.
		if (!stat.isDirectory() || !fs.existsSync(path.join(full, "modinfo.json"))) continue;
		for (const entry of fs.readdirSync(full)) {
			const file = path.join(full, entry);
			if (fs.statSync(file).isFile()) out.set(path.posix.join(folder, entry), hash(file));
		}
	}
	return out;
}

function compare(from, to) {
	const added = [];
	const changed = [];
	const removed = [];
	for (const [rel, h] of from) {
		if (!to.has(rel)) added.push(rel);
		else if (to.get(rel) !== h) changed.push(rel);
	}
	for (const rel of to.keys()) if (!from.has(rel)) removed.push(rel);
	return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

function report(label, diff) {
	const total = diff.added.length + diff.changed.length + diff.removed.length;
	if (total === 0) {
		console.log(`${label}: in step`);
		return 0;
	}
	console.log(`${label}:`);
	for (const rel of diff.added) console.log(`  +  ${rel}`);
	for (const rel of diff.changed) console.log(`  ~  ${rel}`);
	for (const rel of diff.removed) console.log(`  -  ${rel}  (would be deleted)`);
	return total;
}

function apply(srcDir, dstDir, diff) {
	let copied = 0;
	let deleted = 0;
	for (const rel of [...diff.added, ...diff.changed]) {
		const src = path.join(srcDir, rel);
		const dst = path.join(dstDir, rel);
		fs.mkdirSync(path.dirname(dst), { recursive: true });
		fs.copyFileSync(src, dst);
		copied++;
	}
	for (const rel of diff.removed) {
		// Never delete a file the game itself wrote. workshop.json carries the
		// published item id; losing it means the next upload creates a duplicate
		// Workshop entry instead of updating the existing one.
		if (GAME_OWNED.has(path.posix.basename(rel))) {
			console.log(`  kept ${rel} (written by the game)`);
			continue;
		}
		fs.rmSync(path.join(dstDir, rel));
		deleted++;
	}
	// Drop mod folders that ended up empty.
	for (const folder of fs.readdirSync(dstDir)) {
		const full = path.join(dstDir, folder);
		if (fs.statSync(full).isDirectory() && fs.readdirSync(full).length === 0) fs.rmdirSync(full);
	}
	console.log(`${copied} copied, ${deleted} deleted`);
}

function main() {
	const game = gameModsDir();
	const direction = process.argv[2];

	console.log(`repository  ${REPO_MODS}`);
	console.log(`game        ${game}`);
	if (!fs.existsSync(game)) {
		console.error("\nThe game's mods folder does not exist. Set SANDUSTRY_MODS to point at it.");
		process.exit(1);
	}
	console.log();

	const repo = scan(REPO_MODS);
	const installed = scan(game);

	if (!direction) {
		const toGame = report("repository -> game", compare(repo, installed));
		console.log();
		const fromGame = report("game -> repository", compare(installed, repo));
		if (toGame || fromGame) {
			console.log("\nRun with --to-game or --from-game to apply one direction.");
		}
		return;
	}

	if (direction === "--to-game") {
		const diff = compare(repo, installed);
		if (report("repository -> game", diff) === 0) return;
		apply(REPO_MODS, game, diff);
	} else if (direction === "--from-game") {
		const diff = compare(installed, repo);
		if (report("game -> repository", diff) === 0) return;
		apply(game, REPO_MODS, diff);
	} else {
		console.error(`Unknown option "${direction}". Use --to-game or --from-game.`);
		process.exit(1);
	}
}

if (require.main === module) {
	try {
		main();
	} catch (error) {
		console.error("\n" + error.message);
		process.exit(1);
	}
}
