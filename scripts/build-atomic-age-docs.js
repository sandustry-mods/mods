"use strict";

// Builds docs/atomic-age/ - the guide page for the Atomic Age mod.
//
// Everything on the page is read out of the mod itself: the recipe tables, the
// element list with its colours, the reactor constants and the settings schema.
// Writing the guide by hand would guarantee it drifts from the code the first
// time a ratio changes, and this mod's whole tooltip design already follows the
// same rule - describe the tables, never repeat them.
//
//   node scripts/build-atomic-age-docs.js
//
// Element icons are generated from each element's colour variants, so they look
// like what the game actually draws.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..");
const MOD = path.join(ROOT, "mods", "atomic-age");
const OUT = path.join(ROOT, "docs", "atomic-age");

const source = fs.readFileSync(path.join(MOD, "main.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(MOD, "modinfo.json"), "utf8"));

// --- pulling data out of the mod ---

// The tables are plain literals, so the honest way to read them is to evaluate
// the literal itself rather than to re-parse JavaScript with regexes.
function literal(name) {
	const start = source.indexOf(`const ${name} = [`);
	if (start < 0) throw new Error(`could not find "${name}" in main.js`);
	const open = source.indexOf("[", start);

	let depth = 0;
	for (let i = open; i < source.length; i++) {
		const char = source[i];
		if (char === "[") depth++;
		else if (char === "]") {
			depth--;
			if (depth === 0) {
				const text = source.slice(open, i + 1);
				return new Function(`return ${text};`)();
			}
		}
	}
	throw new Error(`unterminated literal for "${name}"`);
}

function constant(name) {
	const match = new RegExp(`const ${name} = (-?[0-9.]+);`).exec(source);
	if (!match) throw new Error(`could not find constant "${name}"`);
	return Number(match[1]);
}

const ELEMENTS = literal("ELEMENTS");
const VAT_RECIPES = literal("VAT_RECIPE_TABLE");
const CENTRIFUGE_RECIPES = literal("CENTRIFUGE_RECIPE_TABLE");
const SMELTER_RECIPES = literal("SMELTER_TABLE");

const NUMBERS = {
	intakeBatches: constant("INTAKE_BATCHES"),
	heatSafe: constant("HEAT_SAFE"),
	heatCritical: constant("HEAT_CRITICAL"),
	steamPerSecond: constant("STEAM_PER_SECOND"),
	heatPerSteam: constant("HEAT_PER_STEAM"),
	pelletSeconds: constant("PELLET_SECONDS"),
	waterReach: constant("WATER_REACH"),
};

const DEFAULTS = {};
for (const [key, field] of Object.entries(manifest.configSchema)) DEFAULTS[key] = field.default;

// Vanilla elements the recipes refer to. The mod looks these up in game; here
// they only need a label and a colour for the icon.
// Colours transcribed from the game, not guessed: the palette entries run through
// its own HSL helper (base hue 35 for sand), and where an element has no colour
// variants its metaColor is used instead. Cinder in particular is dark red, not
// the grey ash its name suggests - an eyeballed palette had it wrong.
const VANILLA = {
	water: { name: "Water", colors: [[102, 204, 255, 255]] },
	sand: { name: "Sand", colors: [[210, 167, 106, 255], [214, 165, 97, 255], [220, 173, 106, 255], [228, 180, 114, 255]] },
	basalt: { name: "Cinder", colors: [[102, 0, 0, 255], [112, 6, 0, 255], [122, 14, 0, 255], [133, 22, 0, 255]] },
	sandium: { name: "Redsand", colors: [[195, 34, 34, 255], [191, 34, 34, 255], [186, 33, 33, 255], [182, 32, 32, 255]] },
	liquidGold: { name: "Liquid Gold", colors: [[255, 215, 0, 255], [235, 198, 0, 255]] },
	oil: { name: "Oil", colors: [[26, 20, 16, 255], [20, 15, 12, 255]] },
	steam: { name: "Steam", colors: [[255, 255, 204, 255], [200, 200, 200, 255]] },
};

function elementOf(id) {
	return ELEMENTS.find((element) => element.id === id) || VANILLA[id] || { name: id, colors: [[128, 128, 128, 255]] };
}

function label(id) {
	return elementOf(id).name;
}

// --- icons ---

let crcTable = null;
function crc32(buffer) {
	if (!crcTable) {
		crcTable = [];
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			crcTable[n] = c >>> 0;
		}
	}
	let c = 0xffffffff;
	for (let i = 0; i < buffer.length; i++) c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

function png(size, pixelAt) {
	const raw = Buffer.alloc(size * (1 + size * 4));
	let offset = 0;
	for (let y = 0; y < size; y++) {
		raw[offset++] = 0;
		for (let x = 0; x < size; x++) {
			const [r, g, b, a] = pixelAt(x, y);
			raw[offset++] = r;
			raw[offset++] = g;
			raw[offset++] = b;
			raw[offset++] = a === undefined ? 255 : a;
		}
	}

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

// Deterministic scatter of the element's own colour variants, which is roughly
// how the game paints a patch of one element.
function elementIcon(element) {
	const variants = element.colors && element.colors.length > 0 ? element.colors : [[128, 128, 128, 255]];
	let seed = 0;
	for (const character of element.id || element.name) seed = (seed * 31 + character.charCodeAt(0)) >>> 0;

	return png(16, (x, y) => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		const pick = (seed >>> 16) % variants.length;
		return variants[pick];
	});
}

// --- localisation ---
//
// Only prose is translated. Every number, ratio and element on the page still
// comes from the mod's tables, so the two languages cannot describe different
// machines - a mistranslation can make a sentence wrong, but never a recipe.
const LOCALES = {
	en: {
		lang: "en",
		iconBase: "icons",
		other: { href: "ru/", label: "Русский" },
		self: "English",
		title: "Atomic Age — Sandustry mod",
		meta: "A nuclear production chain for Sandustry: silicon and acid chemistry, a uranium fuel cycle, and a reactor that turns pellets into power.",
		lede: `A nuclear production chain for <a href="https://store.steampowered.com/app/2434350/Sandustry/">Sandustry</a>:
  smelt sand into silicon, make acid, leach uranium out of redsand, enrich it, press it into pellets and burn them in a reactor.
  Built on the game's official Sandkit API — no third-party loader.`,
		partOf: `Part of <a href="https://github.com/sandustry-mods/mods">uolkx's mods</a>. This page is generated from the mod's own recipe tables, so it cannot drift from what the machines do.`,
		chainHeading: "The chain, end to end",
		cycleCloses: "(the cycle closes)",
		accidentHeading: "Nothing reacts by accident",
		accident1: `There are no contact reactions in this mod, deliberately. Sandkit's contact recipes have no probability and no
conditions — a <em>water + sulphur</em> rule would fire on every touching pair of cells, everywhere on the map, every tick.
Water is not rare in Sandustry: lakes, flooded shafts, rain, Lumlings. One spilled load of sulphur near a shore would
become an unstoppable acid front.`,
		accident2: `So mixing only happens inside a machine you deliberately fed. Sulphur dropped in a lake is just sulphur in a lake.
The bonus: a machine can do what a contact recipe cannot — real ratios, an energy cost and a buffer.`,
		recipesHeading: "Recipes",
		smelterHeading: "Smelter",
		smelterLede: "Vanilla machine. Melts what lies on top of it, fuelled by heat from a Thermal Buffer or lava.",
		smelterNote: (silicon, sulfur) => `Smelter products are deliberately lighter than their feedstock (silicon ${silicon} against sand 150,
sulphur ${sulfur} against cinder 50). The Smelter replaces material in place, so a heavier product would sit on the
machine's face and jam it — the next load could never reach the heat.`,
		feedstockHeading: "Where the feedstock comes from",
		feedstock: `Sand is everywhere. Oil is found in the world and is the good route to sulphur.
<strong>Cinder</strong> is not lying around: it is dug out of <em>Scoria</em> rock — and Scoria is renewable, which is the point.
Drop snow from a Snowmaker onto lava and the lava sets into Scoria, cascading up to twenty cells at a time; mine that and you get Cinder.
So sulphur never runs out, it is just slow: water → Snowmaker → snow → lava → Scoria → Cinder → Smelter, at 35% per piece against oil's 70%.`,
		vatHeading: "Chemical Vat",
		vatLede: (energy) => `Open-topped 4×4 vessel. Drop ingredients in from above, it holds them until a full set is present, then
drops the product out of the bottom for ${energy} energy.`,
		centrifugeHeading: "Centrifuge",
		centrifugeLede: (energy) => `Splits yellowcake. Deterministic — no dice rolls, so a uranium line can be sized on paper.
Costs ${energy} energy per run.`,
		synthesizerHeading: "Synthesizer",
		synthesizerLede: `The vanilla Synthesizer (Aurixite Crystallizer) is the fuel press. It fills all sixteen cells of its area
with one element, then converts the batch for ~800 energy.`,
		colInput: "Input",
		colInputs: "Inputs",
		colOutput: "Output",
		colOutputs: "Outputs",
		colMachine: "Machine",
		smelterCell: "Smelter",
		smelterCellOptional: "Smelter · optional",
		vatCell: "Chemical Vat",
		centrifugeCell: "Centrifuge",
		synthesizerCell: "Synthesizer · 800 energy",
		reactorHeading: "The reactor",
		reactorLede: (rate) => `A Reactor Core burns fuel pellets into heat, and heat is measured in the same units as grid energy — so a core rated
${rate}/s can feed turbine sections worth ${rate} energy per second.`,
		layoutHeading: "Layout",
		shot: "reactor-build.png",
		shotCaption: "A working build: the core with its bank of Turbine Sections running off to the right, a pool of water beside it fed by a pump, and the tooltip reporting what it is doing — burning, two pellets and eighteen water inside, four turbines delivering.",
		diagram: (reach) => `       ^^^^        ^  fuel dropped in from above
  ~~~ #CC# ~~~     #  core, C throat
  ~~~ #CC# ~~~     ~  water, up to ${reach} cells out on either side
  ~~~ #### ~~~
  ~~~ wwww ~~~     w  spent fuel drops here, into water if that is what is below`,
		turbineText: (power) => `Turbine Sections attach to the core and to each other, so a bank of them counts as long as each touches the core or
another section. Every section moves up to ${power} heat per second into the grid; the core's output is the ceiling, so
extra sections are never wasted, they just idle.`,
		routesHeading: "Two ways to take the power out",
		colRoute: "Route",
		colHow: "How",
		colOutputRate: "Output",
		routeTurbine: "Turbine Sections",
		routeTurbineHow: "Bolt onto the core, wire them to a Power Brick",
		routeSteam: "Steam vent",
		routeSteamHow: "No sections — the core vents steam upwards for ordinary Steam Turbines",
		steamNote: (perSteam) => `The steam route is capacity-limited on purpose: one vanilla steam particle carries ${perSteam} energy,
so a full-output core would need hundreds of particles per second. That is the load turbine sections exist to avoid.`,
		unbreakableHeading: "It cannot break",
		unbreakable: (perPellet, seconds, safe, critical) => `The core burns fuel only as fast as its heat can leave. One pellet is therefore worth
<strong>${perPellet} energy in every mode</strong> — a full turbine bank spends it in ${seconds}s, a bare steam vent takes far
longer and wastes nothing. No turbines and no water is simply an idle reactor, not a ruined one. Above ${safe} heat output
tapers off; at ${critical} it stops entirely until things cool down.`,
		zeroHeatNote: (rate) => `A reactor running flat out sits at <em>zero</em> heat — everything it makes leaves immediately. That is
working correctly, not stalling. Watch the tooltip line (<span class="mono">4 turbines: ${rate}/s</span>)
and your battery charge instead.`,
		elementsHeading: "Elements",
		elementsLede: (count) => `All ${count} are registered at once, including the ones only later phases produce: element type ids are handed out in
registration order and stored as numbers in the save, so inserting one later would turn stored yellowcake into something else.
None of them occur in the world naturally — every one is a machine product.`,
		colElement: "Element",
		colMatter: "Matter",
		colDensity: "Density",
		colWhat: "What it is",
		buffersHeading: "Machines hold what you feed them",
		buffers: (batches) => `A machine takes at most ${batches} batches' worth of any one ingredient and leaves the rest lying in its
cavity, where you can take it back with the grabber. Demolish a machine and it hands back everything it was holding.
Hover any machine with the grabber to see its contents, the recipe it is closest to, and what it is short of.`,
		settingsHeading: "Settings",
		colSetting: "Setting",
		colDefault: "Default",
		colDoes: "What it does",
		footer: (version) => `Generated from <span class="mono">mods/atomic-age/main.js</span> by <span class="mono">scripts/build-atomic-age-docs.js</span>.
  Sandustry mod v${version} · built on the official Sandkit API.`,
		names: {},
		descriptions: {},
		settingNotes: {},
	},

	ru: {
		lang: "ru",
		iconBase: "../icons",
		other: { href: "../", label: "English" },
		self: "Русский",
		title: "Atomic Age — мод для Sandustry",
		meta: "Ядерная производственная цепочка для Sandustry: химия кремния и кислоты, топливный цикл урана и реактор, превращающий таблетки в энергию.",
		lede: `Ядерная производственная цепочка для <a href="https://store.steampowered.com/app/2434350/Sandustry/">Sandustry</a>:
  плавим песок в кремний, варим кислоту, выщелачиваем уран из красного песка, обогащаем его, прессуем в таблетки и сжигаем в реакторе.
  Построено на официальном API Sandkit — без сторонних загрузчиков.`,
		partOf: `Часть <a href="https://github.com/sandustry-mods/mods">модов uolkx</a>. Страница генерируется из таблиц самого мода, поэтому разойтись с тем, что делают машины, она не может.`,
		chainHeading: "Цепочка целиком",
		cycleCloses: "(цикл замкнулся)",
		accidentHeading: "Ничего не реагирует случайно",
		accident1: `Контактных реакций в моде нет — намеренно. У контактных рецептов Sandkit нет ни вероятности, ни условий:
правило <em>вода + сера</em> срабатывало бы на каждой соприкасающейся паре клеток, по всей карте, каждый тик.
А воды в Sandustry полно: озёра, затопленные шахты, дождь, Lumling'и. Одна просыпанная у берега партия серы
превратилась бы в неостановимую волну кислоты.`,
		accident2: `Поэтому смешивание происходит только внутри аппарата, куда вы сознательно подали реагенты. Сера, высыпанная в озеро, —
это просто сера в озере. Бонус: аппарат умеет то, чего контактный рецепт не может, — настоящие пропорции, расход энергии и буфер.`,
		recipesHeading: "Рецепты",
		smelterHeading: "Плавильня",
		smelterLede: "Ванильная машина. Плавит то, что лежит сверху, на тепле от Thermal Buffer или лавы.",
		smelterNote: (silicon, sulfur) => `Продукты плавильни намеренно легче сырья (кремний ${silicon} против песка 150,
сера ${sulfur} против золы 50). Плавильня заменяет материал на месте, поэтому продукт тяжелее сырья садился бы на грань машины
и запирал её — следующая порция уже не добралась бы до тепла.`,
		feedstockHeading: "Откуда берётся сырьё",
		feedstock: `Песок есть везде. Нефть встречается в мире и остаётся хорошим путём к сере.
А вот <strong>зола</strong> нигде не валяется: её копают из породы <em>Scoria</em> — и Scoria возобновляема, в этом весь смысл.
Снег из Snowmaker, упавший на лаву, застужает её в Scoria каскадом до двадцати клеток за раз; копаете её — получаете золу.
То есть сера не кончается никогда, она просто медленная: вода → Snowmaker → снег → лава → Scoria → зола → плавильня, 35% за штуку против 70% у нефти.`,
		vatHeading: "Химический чан",
		vatLede: (energy) => `Открытая сверху ёмкость 4×4. Кидайте реагенты сверху: чан держит их, пока не соберётся полный комплект,
затем роняет продукт вниз, тратя ${energy} энергии.`,
		centrifugeHeading: "Центрифуга",
		centrifugeLede: (energy) => `Разделяет жёлтый кек. Детерминированно — без бросков кубика, поэтому линию можно посчитать на бумаге.
Стоит ${energy} энергии за прогон.`,
		synthesizerHeading: "Синтезатор",
		synthesizerLede: `Ванильный Synthesizer (Aurixite Crystallizer) работает прессом. Он набирает все шестнадцать клеток своей области
одним элементом и конвертирует пачку за ~800 энергии.`,
		colInput: "Вход",
		colInputs: "Входы",
		colOutput: "Выход",
		colOutputs: "Выходы",
		colMachine: "Машина",
		smelterCell: "Плавильня",
		smelterCellOptional: "Плавильня · отключаемо",
		vatCell: "Химический чан",
		centrifugeCell: "Центрифуга",
		synthesizerCell: "Синтезатор · 800 энергии",
		reactorHeading: "Реактор",
		reactorLede: (rate) => `Ядро реактора сжигает таблетки в тепло, а тепло измеряется в тех же единицах, что и энергия сети:
ядро на ${rate}/с кормит турбинные секции на ${rate} энергии в секунду.`,
		layoutHeading: "Схема",
		shot: "reactor-build.png",
		shotCaption: "Рабочая сборка: ядро с банком турбинных секций вправо, рядом бассейн, вода подаётся насосом по трубе. Тултип показывает, что происходит: горит, внутри две таблетки и восемнадцать воды, четыре турбины отдают энергию.",
		diagram: (reach) => `       ^^^^        ^  топливо подаётся сверху
  ~~~ #CC# ~~~     #  корпус, C горловина
  ~~~ #CC# ~~~     ~  вода, до ${reach} клеток в каждую сторону
  ~~~ #### ~~~
  ~~~ wwww ~~~     w  сюда падает ОЯТ — в воду, если внизу вода`,
		turbineText: (power) => `Турбинные секции цепляются к ядру и друг к другу: банк считается целиком, пока каждая секция касается ядра
или другой секции. Каждая переносит в сеть до ${power} тепла в секунду; потолок задаёт само ядро, поэтому лишние секции
не пропадают — они просто простаивают.`,
		routesHeading: "Два способа снять энергию",
		colRoute: "Способ",
		colHow: "Как",
		colOutputRate: "Мощность",
		routeTurbine: "Турбинные секции",
		routeTurbineHow: "Пристроить к ядру и протянуть провод до Power Brick",
		routeSteam: "Паровой выхлоп",
		routeSteamHow: "Без секций ядро выпускает пар вверх — под обычные паровые турбины",
		steamNote: (perSteam) => `Паровой путь ограничен по пропускной способности намеренно: одна ванильная частица пара несёт ${perSteam} энергии,
поэтому ядру на полной мощности понадобились бы сотни частиц в секунду. Ровно от этой нагрузки турбинные секции и спасают.`,
		unbreakableHeading: "Он не ломается",
		unbreakable: (perPellet, seconds, safe, critical) => `Ядро жжёт топливо ровно с той скоростью, с какой тепло успевает уходить.
Поэтому одна таблетка стоит <strong>${perPellet} энергии в любом режиме</strong>: полный банк турбин расходует её за ${seconds} с,
голый паровой выхлоп растягивает надолго и не теряет ни единицы. «Ни турбин, ни воды» — это просто простаивающий реактор, а не
испорченный. Выше ${safe} тепла выработка снижается, на ${critical} — прекращается, пока ядро не остынет.`,
		zeroHeatNote: (rate) => `Реактор на полной мощности показывает <em>ноль</em> тепла — всё, что он производит, тут же уходит.
Это нормальная работа, а не простой. Смотрите на строку тултипа (<span class="mono">4 turbines: ${rate}/s</span>)
и на заряд батареи.`,
		elementsHeading: "Элементы",
		elementsLede: (count) => `Все ${count} регистрируются сразу, включая те, что производятся только в поздних фазах: id типа элемента выдаётся
в порядке регистрации и хранится в сейве числом, поэтому вставка нового элемента в середину превратила бы сохранённый жёлтый кек
во что-то другое. Ни один из них не встречается в мире сам по себе — все они продукты машин.`,
		colElement: "Элемент",
		colMatter: "Материя",
		colDensity: "Плотность",
		colWhat: "Что это",
		buffersHeading: "Машины держат то, чем вы их кормите",
		buffers: (batches) => `Машина берёт не больше ${batches} порций рецепта любого ингредиента, остальное остаётся лежать в полости —
оттуда его можно забрать граббером. При сносе машина возвращает всё, что держала. Наведите на любую машину граббером, чтобы увидеть
содержимое, ближайший рецепт и чего не хватает.`,
		settingsHeading: "Настройки",
		colSetting: "Настройка",
		colDefault: "По умолчанию",
		colDoes: "Что делает",
		settingsNote: "Названия настроек оставлены как в игре — интерфейс мода английский.",
		footer: (version) => `Сгенерировано из <span class="mono">mods/atomic-age/main.js</span> скриптом <span class="mono">scripts/build-atomic-age-docs.js</span>.
  Мод для Sandustry v${version} · на официальном API Sandkit.`,

		names: {
			silicon: "Кремний",
			sulfur: "Сера",
			acid: "Кислота",
			dopedSilicon: "Легированный кремний",
			wafer: "Пластина",
			yellowcake: "Жёлтый кек",
			enrichedUranium: "Обогащённый уран",
			depletedUranium: "Обеднённый уран",
			fuelPellet: "Топливная таблетка",
			spentFuel: "ОЯТ",
			deuterium: "Дейтерий",
			tritium: "Тритий",
			plasma: "Плазма",
			water: "Вода",
			sand: "Песок",
			basalt: "Зола",
			sandium: "Красный песок",
			liquidGold: "Жидкое золото",
			oil: "Нефть",
			steam: "Пар",
		},
		descriptions: {
			silicon: "Песок, переплавленный в элемент. Легче песка, поэтому всплывает и не запирает плавильню.",
			sulfur: "Лёгкий жёлтый порошок из нефти или золы. Всплывает из обеих и инертен, пока не попадёт в чан с водой.",
			acid: "Делается из воды и серы в химическом чане. Растворяет только то, что скажет чан, и ничего больше.",
			dopedSilicon: "Кремний, смешанный с жидким золотом. До пластины остаётся одна кислотная ванна.",
			wafer: "Протравленный легированный кремний. Электроника, которая понадобится поздним машинам.",
			yellowcake: "Урановый концентрат, выщелоченный кислотой из красного песка. До топлива нужно обогащение.",
			enrichedUranium: "Делящаяся фракция жёлтого кека. Прессуется в топливные таблетки.",
			depletedUranium: "Остаток после обогащения. Плотный, тусклый — пригодится бланкету в будущем.",
			fuelPellet: "Прессованное реакторное топливо. Сжигается в ядре реактора.",
			spentFuel: "Отработавшая таблетка. Чан и достаточно кислоты вернут часть урана.",
			deuterium: "Тяжёлый водород. Топливо синтеза — для фазы, которая ещё не написана.",
			tritium: "Нарабатывается из обеднённого урана рядом с работающим реактором. Вторая половина топлива синтеза.",
			plasma: "Горящее топливо синтеза в магнитной ловушке. Внутрь не заходить.",
		},
	},
};

// --- page ---

function escape(text) {
	return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function number(value) {
	return value.toLocaleString("en-US").replace(/,/g, " ");
}

function buildPage(locale) {
	const T = locale;

	const nameOf = (id) => T.names[id] || elementOf(id).name;

	const iconTag = (id, size = 24) =>
		// No lazy loading: there are only a couple of dozen 16px icons, and lazy ones
		// come up blank when the page is scrolled programmatically or printed.
		`<img class="icon" src="${T.iconBase}/${id}.png" width="${size}" height="${size}" alt="">`;

	const itemTag = (id, count) => {
		const amount = count === undefined ? "" : `<span class="count">${count}</span>`;
		return `<span class="item">${iconTag(id)}${amount}<span class="name">${escape(nameOf(id))}</span></span>`;
	};

	const pairs = (map) =>
		Object.entries(map)
			.map(([id, count]) => itemTag(id, count))
			.join('<span class="plus">+</span>');

	// Vanilla machines get no icon: their sprites belong to the game, and shipping
	// them on a public page would be redistributing someone else's art.
	const recipeRow = (inputs, outputs, machineId, note) => {
		const icon = machineId && machineId.startsWith("uolkx") ? `${iconTag(machineId, 20)} ` : "";
		return `
      <tr>
        <td class="side">${pairs(inputs)}</td>
        <td class="arrow">→</td>
        <td class="side">${outputs}</td>
        <td class="where">${icon}${escape(note)}</td>
      </tr>`;
	};

	const smelterRows = SMELTER_RECIPES.map((recipe) => {
		const outputs = recipe.outputs
			.map((output) => `${itemTag(output.id)}<span class="chance">${Math.round(output.chance * 100)}%</span>`)
			.join('<span class="plus">+</span>');
		return recipeRow({ [recipe.input]: 1 }, outputs, null, recipe.gate ? T.smelterCellOptional : T.smelterCell);
	}).join("");

	const vatRows = VAT_RECIPES.map((recipe) =>
		recipeRow(recipe.inputs, pairs(recipe.outputs), "uolkxChemicalVat", T.vatCell)
	).join("");

	const centrifugeRows = CENTRIFUGE_RECIPES.map((recipe) =>
		recipeRow(recipe.inputs, pairs(recipe.outputs), "uolkxCentrifuge", T.centrifugeCell)
	).join("");

	const synthesizerRow = recipeRow({ enrichedUranium: 16 }, pairs({ fuelPellet: 16 }), null, T.synthesizerCell);

	const elementRows = ELEMENTS.map(
		(element) => `
      <tr>
        <td>${iconTag(element.id)} <strong>${escape(nameOf(element.id))}</strong></td>
        <td class="mono">${element.matter}</td>
        <td class="mono">${element.density}</td>
        <td class="dim">${escape(T.descriptions[element.id] || element.description)}</td>
      </tr>`
	).join("");

	const settingRows = Object.entries(manifest.configSchema)
		.map(
			([, field]) => `
      <tr>
        <td class="mono">${escape(field.labelKey)}</td>
        <td class="mono">${escape(String(field.default))}</td>
        <td class="dim">${escape(field.descriptionKey)}</td>
      </tr>`
		)
		.join("");

	const perPellet = number(DEFAULTS.reactorHeatPerSecond * NUMBERS.pelletSeconds);

	return `<!doctype html>
<html lang="${T.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(T.title)}</title>
<meta name="description" content="${escape(T.meta)}">
<style>
  :root {
    --bg: #0e1116; --panel: #161b23; --panel-2: #1d232d; --line: #2b3441;
    --text: #dbe3ee; --dim: #8b98aa; --accent: #7ad46b; --warn: #f59e0b;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text);
    font: 15px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .wrap { max-width: 940px; margin: 0 auto; padding: 40px 20px 80px; }
  header { margin-bottom: 32px; border-bottom: 1px solid var(--line); padding-bottom: 24px; }
  h1 { font-size: 30px; margin: 0 0 8px; letter-spacing: -.02em; }
  h2 { font-size: 20px; margin: 40px 0 12px; letter-spacing: -.01em; }
  h3 { font-size: 16px; margin: 24px 0 8px; color: var(--dim); text-transform: uppercase; letter-spacing: .06em; }
  p { margin: 0 0 14px; }
  a { color: var(--accent); }
  .lede { color: var(--dim); font-size: 17px; }
  .langs { float: right; font-size: 13px; color: var(--dim); }
  .langs a { margin-left: 8px; }
  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 18px 20px; margin: 16px 0; }
  .icon { image-rendering: pixelated; vertical-align: middle; }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--line); vertical-align: middle; }
  th { color: var(--dim); font-weight: 600; font-size: 13px; text-transform: uppercase; letter-spacing: .05em; }
  .mono { font-family: var(--mono); font-size: 13px; }
  .dim { color: var(--dim); font-size: 14px; }
  .item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
  .item .name { font-size: 14px; }
  .count { font-family: var(--mono); font-size: 12px; background: var(--panel-2);
    border: 1px solid var(--line); border-radius: 4px; padding: 0 5px; }
  .chance { font-family: var(--mono); font-size: 12px; color: var(--dim); }
  .plus { color: var(--dim); margin: 0 8px; }
  .arrow { color: var(--accent); font-size: 18px; text-align: center; width: 40px; }
  .side { min-width: 240px; }
  .where { color: var(--dim); font-size: 13px; white-space: nowrap; }
  .scroll { overflow-x: auto; }
  .chain { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 10px 0; }
  .chain .step { display: inline-flex; align-items: center; gap: 6px; background: var(--panel-2);
    border: 1px solid var(--line); border-radius: 8px; padding: 6px 10px; }
  .chain .to { color: var(--dim); }
  pre { background: var(--panel-2); border: 1px solid var(--line); border-radius: 8px;
    padding: 14px 16px; overflow-x: auto; font-family: var(--mono); font-size: 13px; line-height: 1.5; }
  .note { border-left: 3px solid var(--warn); padding-left: 14px; color: var(--dim); }
  figure { margin: 18px 0; }
  figure img { width: 100%; height: auto; display: block; border: 1px solid var(--line);
    border-radius: 10px; image-rendering: pixelated; }
  figcaption { color: var(--dim); font-size: 13px; margin-top: 8px; }
  footer { margin-top: 56px; padding-top: 20px; border-top: 1px solid var(--line); color: var(--dim); font-size: 13px; }
</style>
</head>
<body>
<div class="wrap">

<header>
  <div class="langs">${escape(T.self)} · <a href="${T.other.href}">${escape(T.other.label)}</a></div>
  <h1>Atomic Age</h1>
  <p class="lede">${T.lede}</p>
  <p class="dim">${T.partOf}</p>
</header>

<h2>${escape(T.chainHeading)}</h2>
<div class="panel">
  <div class="chain">
    <span class="step">${iconTag("sand")} ${escape(nameOf("sand"))}</span><span class="to">→ ${escape(T.smelterHeading.toLowerCase())} →</span>
    <span class="step">${iconTag("silicon")} ${escape(nameOf("silicon"))}</span><span class="to">+</span>
    <span class="step">${iconTag("liquidGold")} ${escape(nameOf("liquidGold"))}</span><span class="to">→ ${escape(T.vatHeading.toLowerCase())} →</span>
    <span class="step">${iconTag("dopedSilicon")} ${escape(nameOf("dopedSilicon"))}</span><span class="to">+ ${escape(nameOf("acid").toLowerCase())} →</span>
    <span class="step">${iconTag("wafer")} ${escape(nameOf("wafer"))}</span>
  </div>
  <div class="chain">
    <span class="step">${iconTag("oil")} ${escape(nameOf("oil"))}</span><span class="to">/</span>
    <span class="step">${iconTag("basalt")} ${escape(nameOf("basalt"))}</span><span class="to">→ ${escape(T.smelterHeading.toLowerCase())} →</span>
    <span class="step">${iconTag("sulfur")} ${escape(nameOf("sulfur"))}</span><span class="to">+</span>
    <span class="step">${iconTag("water")} ${escape(nameOf("water"))}</span><span class="to">→ ${escape(T.vatHeading.toLowerCase())} →</span>
    <span class="step">${iconTag("acid")} ${escape(nameOf("acid"))}</span>
  </div>
  <div class="chain">
    <span class="step">${iconTag("sandium")} ${escape(nameOf("sandium"))}</span><span class="to">+ ${escape(nameOf("acid").toLowerCase())} →</span>
    <span class="step">${iconTag("yellowcake")} ${escape(nameOf("yellowcake"))}</span><span class="to">→ ${escape(T.centrifugeHeading.toLowerCase())} →</span>
    <span class="step">${iconTag("enrichedUranium")} ${escape(nameOf("enrichedUranium"))}</span><span class="to">→ ${escape(T.synthesizerHeading.toLowerCase())} →</span>
    <span class="step">${iconTag("fuelPellet")} ${escape(nameOf("fuelPellet"))}</span><span class="to">→ ${escape(T.reactorHeading.toLowerCase())} → ⚡</span>
  </div>
  <div class="chain">
    <span class="step">${iconTag("spentFuel")} ${escape(nameOf("spentFuel"))}</span><span class="to">+ ${escape(nameOf("acid").toLowerCase())} →</span>
    <span class="step">${iconTag("yellowcake")} ${escape(nameOf("yellowcake"))}</span><span class="to">${escape(T.cycleCloses)}</span>
  </div>
</div>

<h2>${escape(T.accidentHeading)}</h2>
<p>${T.accident1}</p>
<p>${T.accident2}</p>

<h2>${escape(T.recipesHeading)}</h2>

<h3>${escape(T.smelterHeading)}</h3>
<p class="dim">${escape(T.smelterLede)}</p>
<div class="scroll"><table>
  <thead><tr><th>${escape(T.colInput)}</th><th></th><th>${escape(T.colOutput)}</th><th>${escape(T.colMachine)}</th></tr></thead>
  <tbody>${smelterRows}</tbody>
</table></div>
<p class="note">${escape(T.smelterNote(elementOf("silicon").density, elementOf("sulfur").density))}</p>

<h3>${escape(T.feedstockHeading)}</h3>
<p class="dim">${T.feedstock}</p>

<h3>${escape(T.vatHeading)}</h3>
<p class="dim">${escape(T.vatLede(DEFAULTS.energyPerReaction))}</p>
<div class="scroll"><table>
  <thead><tr><th>${escape(T.colInputs)}</th><th></th><th>${escape(T.colOutputs)}</th><th>${escape(T.colMachine)}</th></tr></thead>
  <tbody>${vatRows}</tbody>
</table></div>

<h3>${escape(T.centrifugeHeading)}</h3>
<p class="dim">${escape(T.centrifugeLede(DEFAULTS.energyPerEnrichment))}</p>
<div class="scroll"><table>
  <thead><tr><th>${escape(T.colInputs)}</th><th></th><th>${escape(T.colOutputs)}</th><th>${escape(T.colMachine)}</th></tr></thead>
  <tbody>${centrifugeRows}</tbody>
</table></div>

<h3>${escape(T.synthesizerHeading)}</h3>
<p class="dim">${escape(T.synthesizerLede)}</p>
<div class="scroll"><table>
  <thead><tr><th>${escape(T.colInputs)}</th><th></th><th>${escape(T.colOutputs)}</th><th>${escape(T.colMachine)}</th></tr></thead>
  <tbody>${synthesizerRow}</tbody>
</table></div>

<h2>${escape(T.reactorHeading)}</h2>
<p>${escape(T.reactorLede(DEFAULTS.reactorHeatPerSecond))}</p>

<h3>${escape(T.layoutHeading)}</h3>
<pre>${escape(T.diagram(NUMBERS.waterReach))}</pre>
<figure>
  <img src="${T.iconBase.replace("icons", "")}${T.shot}" alt="">
  <figcaption>${escape(T.shotCaption)}</figcaption>
</figure>
<p>${escape(T.turbineText(DEFAULTS.turbinePowerPerSecond))}</p>

<h3>${escape(T.routesHeading)}</h3>
<div class="scroll"><table>
  <thead><tr><th>${escape(T.colRoute)}</th><th>${escape(T.colHow)}</th><th>${escape(T.colOutputRate)}</th></tr></thead>
  <tbody>
    <tr><td>${iconTag("uolkxTurbineSection", 20)} ${escape(T.routeTurbine)}</td>
        <td class="dim">${escape(T.routeTurbineHow)}</td>
        <td class="mono">${DEFAULTS.reactorHeatPerSecond}/s</td></tr>
    <tr><td>${escape(T.routeSteam)}</td>
        <td class="dim">${escape(T.routeSteamHow)}</td>
        <td class="mono">≈${NUMBERS.steamPerSecond * NUMBERS.heatPerSteam}/s</td></tr>
  </tbody>
</table></div>
<p class="note">${escape(T.steamNote(NUMBERS.heatPerSteam))}</p>

<h3>${escape(T.unbreakableHeading)}</h3>
<p>${T.unbreakable(perPellet, NUMBERS.pelletSeconds, number(NUMBERS.heatSafe), number(NUMBERS.heatCritical))}</p>
<p class="note">${T.zeroHeatNote(DEFAULTS.reactorHeatPerSecond)}</p>

<h2>${escape(T.elementsHeading)}</h2>
<p class="dim">${escape(T.elementsLede(ELEMENTS.length))}</p>
<div class="scroll"><table>
  <thead><tr><th>${escape(T.colElement)}</th><th>${escape(T.colMatter)}</th><th>${escape(T.colDensity)}</th><th>${escape(T.colWhat)}</th></tr></thead>
  <tbody>${elementRows}</tbody>
</table></div>

<h2>${escape(T.buffersHeading)}</h2>
<p>${escape(T.buffers(NUMBERS.intakeBatches))}</p>

<h2>${escape(T.settingsHeading)}</h2>
${T.settingsNote ? `<p class="dim">${escape(T.settingsNote)}</p>` : ""}
<div class="scroll"><table>
  <thead><tr><th>${escape(T.colSetting)}</th><th>${escape(T.colDefault)}</th><th>${escape(T.colDoes)}</th></tr></thead>
  <tbody>${settingRows}</tbody>
</table></div>

<footer>${T.footer(manifest.version)}</footer>

</div>
</body>
</html>
`;
}

// --- write ---

fs.mkdirSync(path.join(OUT, "icons"), { recursive: true });
fs.mkdirSync(path.join(OUT, "ru"), { recursive: true });

for (const element of ELEMENTS) {
	fs.writeFileSync(path.join(OUT, "icons", `${element.id}.png`), elementIcon(element));
}
for (const [id, element] of Object.entries(VANILLA)) {
	fs.writeFileSync(path.join(OUT, "icons", `${id}.png`), elementIcon({ id, ...element }));
}

// Machine icons are the mod's own sprites.
const sprites = {
	uolkxChemicalVat: "vat.png",
	uolkxCentrifuge: "centrifuge.png",
	uolkxReactorCore: "reactor.png",
	uolkxTurbineSection: "turbine.png",
};
for (const [id, file] of Object.entries(sprites)) {
	fs.copyFileSync(path.join(MOD, file), path.join(OUT, "icons", `${id}.png`));
}

fs.writeFileSync(path.join(OUT, "index.html"), buildPage(LOCALES.en));
fs.writeFileSync(path.join(OUT, "ru", "index.html"), buildPage(LOCALES.ru));

console.log(`wrote ${path.relative(ROOT, path.join(OUT, "index.html"))} and ru/index.html`);
console.log(`  ${ELEMENTS.length} mod elements, ${Object.keys(VANILLA).length} vanilla, ${Object.keys(sprites).length} machine icons`);
console.log(`  recipes: ${SMELTER_RECIPES.length} smelter, ${VAT_RECIPES.length} vat, ${CENTRIFUGE_RECIPES.length} centrifuge`);
