# Моды для Sandustry

[English](README.md) · **Русский**

Восемь модов для [Sandustry](https://store.steampowered.com/app/2434350/Sandustry/) на официальном API **Sandkit** — без стороннего загрузчика и без правки `app.asar`. Подписался в Workshop — работает.

| мод | что делает | Workshop |
| --- | --- | --- |
| [Steam Turbine Mk2](mods/steam-turbine-mk2) | Паровая турбина второго уровня: выдаёт в несколько раз больше энергии из того же пара. | [3783707406](https://steamcommunity.com/sharedfiles/filedetails/?id=3783707406) |
| [Electric Thermal Buffers](mods/thermal-power) | Термобуферы на электричестве вместо таскания лавы и льда. | [3783398003](https://steamcommunity.com/sharedfiles/filedetails/?id=3783398003) |
| [Flow Meter](mods/flow-meter) | Показывает реальную пропускную способность лент и фильтров. | [3783111599](https://steamcommunity.com/sharedfiles/filedetails/?id=3783111599) |
| [Power Monitor](mods/power-monitor) | Компактная сводка: сеть в плюсе или в минусе. | [3783239581](https://steamcommunity.com/sharedfiles/filedetails/?id=3783239581) |
| [Mod Inspector](mods/mod-inspector) | Какие моды загружены, в каком порядке и какие упали. | [3783397350](https://steamcommunity.com/sharedfiles/filedetails/?id=3783397350) |
| [Debug Toggle](mods/debug-toggle) | Переключатели встроенных отладочных инструментов игры. | [3783406459](https://steamcommunity.com/sharedfiles/filedetails/?id=3783406459) |
| [Creative Mode](mods/creative-mode) | Читы, кисть элементов и инспектор в одной плавающей панели. | не опубликован |
| [Extra Video Settings](mods/extra-settings) | Настройки графики, которые в игре работают, но не имеют элемента управления. | не опубликован |

Каждый мод — папка, которую игра читает напрямую. Скопировал в папку модов, и он работает; сборка не нужна.

```
macOS    ~/Library/Application Support/sandustry/mods/
Windows  %AppData%\sandustry\mods\
```

## Соглашения

Все моды здесь следуют двум правилам, которые стоит перенять и другим:

**Мод появляется в Options → Mods, только если объявил непустую `configSchema`.** Это поведение игры, а не наш выбор.

**Первая настройка всегда `enabled`.** Штатного способа выключить мод, не отписываясь, у игры нет — эта настройка его заменяет. [Обоснование и предложение сделать это общим соглашением](docs/settings-and-enable-convention.ru.md) ([en](docs/settings-and-enable-convention.md)).

## Проверка до запуска игры

Собственный загрузчик игры — это обычный CommonJS внутри `app.asar`, его можно вызвать напрямую. Так ловятся ошибки манифеста, отсутствующий `preview.png` и синтаксические промахи, которые иначе падают *молча*: `import` в энтри бросает `Unexpected token 'export'`, мод просто не запускается, и в интерфейсе об этом ни слова.

```sh
node scripts/validate.js              # все моды
node scripts/validate.js flow-meter   # один
```

При первом запуске загрузчик извлекается из твоей же установки в `.loader/` (в `.gitignore`). Если игра лежит нестандартно — переменная `SANDUSTRY_RESOURCES`.

## Если сам пишешь мод

[`CLAUDE.md`](CLAUDE.md) — рабочие заметки по этим модам: грабли, причины неочевидных решений и то, что API позволяет и не позволяет. Написано для того, кто возьмёт код следующим.

По самому API есть сгенерированная карта всей поверхности — каждый доступный моду метод и ограничения, которых нет ни в одной документации: **[sandkit-surface-map](../../../sandkit-surface-map)**.

Здесь же лежит [гайд по включению скрытого отладочного меню игры](docs/debug-menu-guide.bbcode.txt) — модов для этого не нужно вообще.

## Статус

Все восемь — альфа. Они работают, и в описаниях честно указаны ограничения, но шероховатости и ломающие изменения между версиями возможны. Баг-репорты и отзывы приветствуются.

## Лицензия

MIT. Проект не аффилирован с Sandustry и её разработчиками.
