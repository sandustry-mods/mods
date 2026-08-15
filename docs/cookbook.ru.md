# Кукбук

[English](cookbook.md)

«Хочу сделать X» → работающий код, который это уже делает, и грабли, которые к нему прилагаются.

Все ссылки ведут на моды из этого репозитория — поддерживаемые и выпущенные, а не на сниппеты, написанные ради туториала. Изменится API — изменятся и они.

Скелет для старта: [`examples/starter`](../examples/starter). Что вообще есть в API и чего он делать отказывается — [карта поверхности](https://sandustry-mods.github.io/sandkit-surface-map/ru/).

---

## Четыре вещи, нужные любому моду

**Энтри — это скрипты, а не модули.** Игра компилирует `main.js` через `new Function("__sandkit", …)` внутри асинхронной IIFE. `await` на верхнем уровне работает, `sandkit` уже в области видимости, но один `import` или `export` бросает `Unexpected token 'export'` — и мод появляется в списке, ничего не делает и ничего не сообщает.

**Объяви настройки или останься невидимым.** Мод появляется в Options → Mods, только если `configSchema` непустая. Типы полей: `number`, `boolean`, `choice`. Свободного текстового поля нет, и при попытке загрузчик отвергает весь манифест.

**Первой настройкой делай `enabled`.** Игра не умеет выключать мод без отписки. Все моды здесь закрывают этот пробел одинаково. → [предложение](settings-and-enable-convention.ru.md)

**Проверяй до запуска.** `npm run validate` гоняет собственный загрузчик игры и ловит именно молчаливые отказы — те, при которых ничего не появляется и ничего не логируется.

---

## Нарисовать панель

→ [`mods/power-monitor/main.js`](../mods/power-monitor/main.js) — вся форма целиком: компонент, таймер опроса, оба гейта.

```js
const React = sandkit.react;
const h = React.createElement;
const dispose = api.ui.inject("my-panel", MyPanel);
```

JSX нет — файл никогда не компилируется. Игра не пушит обновления во внедрённый UI, поэтому всё, что показывает живое состояние, опрашивает само:

```js
React.useEffect(() => {
  const id = setInterval(() => bump((v) => v + 1), 150);
  return () => clearInterval(id);
}, []);
```

**Грабли: гейти по сцене, и пиши это как hide-list.** Внедрённый UI рисуется поверх всех экранов, включая главное меню, и остаётся смонтированным после выхода из мира. Прячь на сценах, которые ты уверенно опознал как меню. Ошибка в *show*-листе гасит твой UI везде; ошибка в hide-листе всего лишь покажет его не там. → функция `inGame()` в том же файле.

Для панели, привязанной над хотбаром и обновляющейся при смене предмета, всю бухгалтерию берёт на себя `api.ui.overlays.register("hotbar", id, render)`.

## Рисовать в мире, а не на HUD

→ [`mods/thermal-power/main.js`](../mods/thermal-power/main.js) — обводки вокруг построек.

```js
const cell = api.rendering.getGridMetrics().snapGridCellSize;
api.rendering.withOverlayContext((ctx) => { /* обычный canvas 2d */ });
```

Клетки в экранные координаты переводит `api.rendering.getDrawPositionAtCell`. Замер двух соседних клеток даёт текущий зум, не спрашивая о нём отдельно.

## Показать подсказку под курсором

→ [`mods/flow-meter/main.js`](../mods/flow-meter/main.js)

`api.input.getMouseCellPosition()` даёт клетку под указателем; что там лежит, расскажут `api.structures.getAtCell`, `api.elements.getTypeAtCell` и `api.terrains.getDataAtCell`.

## Читать и писать свои настройки

→ [`mods/debug-toggle/main.js`](../mods/debug-toggle/main.js) — достаточно мал, чтобы прочесть за один присест.

```js
api.settings.get("fieldId");
api.settings.onChange((values) => { /* применяется сразу */ });
```

Читай настройку в момент использования, а не кешируй при загрузке — тогда переключатель сработает без перезагрузки.

## Сохранить состояние

→ [`mods/mod-inspector/main.js`](../mods/mod-inspector/main.js) — использует оба вида, и по разным причинам.

```js
api.storage.set(MOD_ID, "key", value);   // едет вместе с сейвом
api.storage.local.set("key", value);     // остаётся на этой машине
```

Позиция панели — локальна для машины. Всё, что описывает мир, место в сейве.

## Добавить машину

→ [`mods/steam-turbine-mk2/main.js`](../mods/steam-turbine-mk2/main.js)

```js
await api.sprites.loadFromMod("mySprite", "sprite.png");
api.structures.register({ id, name, description, categoryKey, buildModes, variants, render });
```

Размер рендера задаётся в **пикселях**, а клетка — 4 px, поэтому спрайт 16×16 даёт машину 4×4 клетки; отсюда же и начисление энергии по `4 * Math.floor(x / 4)`. Если передать `name` и `description` обычными строками, ключи перевода зарегистрируются сами.

**Грабли: удаление мода оставляет постройки-сироты.** Постройки модов сохраняются под строковым id. Уберёшь мод — в сейве останутся записи, которых никто не узнаёт. Напиши об этом в описании.

## Подключить к энергосети

→ [`mods/steam-turbine-mk2/main.js`](../mods/steam-turbine-mk2/main.js) вырабатывает, [`mods/thermal-power/main.js`](../mods/thermal-power/main.js) потребляет.

```js
api.energy.registerType(id, "conductor");        // отдаёт в сеть, сам не хранит
api.energy.addAtCell(x, y, amount, options);     // возвращает, сколько сеть приняла
api.energy.consume(amount, { allOrNothing: true });
```

Вешай визуальную отдачу на **возвращаемое значение** `addAtCell`, а не на сам факт выработки. Тогда машина, не подключённая ни к чему, будет заметно молчать — и это сообщит игроку правду.

## Реагировать на отдельные частицы

→ [`mods/steam-turbine-mk2/worker.js`](../mods/steam-turbine-mk2/worker.js) — единственный мод здесь с воркер-энтри.

Это обязано жить в воркере: главный поток не видит движения частиц. В манифесте объявляется `workerEntry`.

```js
api.events.on("element:moved", (payload) => { … }, { guard: { elementType: steam } });
```

**Гвард обязателен** для `element:moved` и `terrain:update` — без него подписка бросает исключение, и в нём должно быть ровно одно из `elementType` или `terrainType`. Симуляция вообще не эмитит эти события, пока нет обработчика на нужный тип, так что гвард здесь не столько фильтр, сколько выключатель.

## Связь между main и worker

→ [`mods/steam-turbine-mk2/`](../mods/steam-turbine-mk2) — обе половины.

Worker → main — обычное событие, произвольный payload проходит нетронутым:

```js
api.main.emitEvent("my.mod:thing", payload);   // worker
api.events.on("my.mod:thing", handler);        // main
```

Из main в worker сообщений **нет вообще**. Канал ровно один: общий буфер, который создаёт энтри main на верхнем уровне и запрашивает воркер.

```js
const flag = api.shared.buffers.create("enabled", { type: "uint8", length: 1 });  // main
const flag = api.shared.buffers.require("enabled", { type: "uint8", length: 1 }); // worker
```

Ключи с обеих сторон неймспейсятся по id мода, а энтри main всегда грузятся первыми. Через этот байт воркер и узнаёт, включён ли твой мод.

## Массово красить и читать клетки

→ [`mods/creative-mode/main.js`](../mods/creative-mode/main.js)

```js
api.grid.forEachCellInCircle(x, y, radius, (cx, cy) => { … });
api.elements.createAtCellWhenIdle(x, y, elementType);
```

Суффикс `WhenIdle` — не украшение: такие вызовы ставятся в очередь до паузы между шагами симуляции. Вызывать из главного потока.

## Добавить узел исследований

→ [`mods/steam-turbine-mk2/main.js`](../mods/steam-turbine-mk2/main.js)

```js
api.tech.registerNode(techId, definition, { parentId: sandkit.enums.Tech.SteamTurbine });
```

Узел сам встаёт в первый свободный слот под родителем и **бросает исключение** при дубликате id, отсутствующем родителе или заполненном ряде. Оборачивай его отдельно: упавший узел оставляет рабочую постройку, которую нечем открыть, поэтому падать он должен громко.

---

## Чего API не сделает

Проверено по поставляемому коду, а не выведено из молчания:

- **Открыть панель у уже стоящей машины.** Ванильные панели Фильтра и Sound Box открываются захардкоженными проверками по id постройки, и ни одно событие не сообщает о взаимодействии игрока с постройкой. Настройка в момент постройки есть — `api.structures.registerPlacementConfig`, значения попадают в `structure.data` — но после этого ничего.
- **Трогать файловую систему и сеть.** Ничто в этой поверхности не дотягивается до Node.
- **Выполниться до старта игры.** Энтри работают при инициализации мира, один раз за процесс. Отсюда же следует: мод, пропустивший работу из-за выключенной настройки, останется пропущенным до перезапуска игры. Гейти поведение, а не регистрацию.
- **Отменить регистрацию.** Типы энергии, постройки, процессоры и подписки на события — навсегда до конца сессии.

Полный список и справочник по методам — на [карте поверхности](https://sandustry-mods.github.io/sandkit-surface-map/ru/).
