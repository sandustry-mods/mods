/*
 * Sandustry Save Doctor — diagnosis engine.
 *
 * Pure logic over a decompressed save's `store` object. No DOM, no gzip:
 * the browser page and the node test suite both load this file and feed it
 * an already-parsed store.
 *
 * Everything here is derived from dist/js/bundle.js of the shipped game
 * (the storyProgression mod), not from guesswork:
 *   - a step with blocksFactoryLevel sets store.factoryLevelCap = current level
 *     when it becomes active, and clears it when it is completed
 *   - the effective factory level is min(viability.level, factoryLevelCap)
 *   - a step marked manualTriggerOnly is not auto-advanced into; the story
 *     parks on currentStep = null until the world triggers it
 */
var SaveDoctor = (function () {
  'use strict';

  // Story steps in the order the game registers them, with the flags that
  // matter for lock detection. Game version 0.5.2 / 0.5.3.
  var STEPS = [
    { id: 'establish_wet_sand_processing',    objective: 'factoryLevel' },
    { id: 'establish_burnt_residue_processing', objective: 'factoryLevel' },
    { id: 'investigate_anomaly',              objective: 'waypoint', blocksFactoryLevel: true },
    { id: 'retrieve_void_orb',                objective: 'factoryLevel', requireAccept: false },
    { id: 'establish_peak_energy',            objective: 'factoryLevel' },
    { id: 'secure_stratacore',                objective: 'custom', blocksFactoryLevel: true, manualTriggerOnly: true },
    { id: 'resume_factory_expansion',         objective: 'custom' },
    { id: 'produce_auralite',                 objective: 'custom', blocksFactoryLevel: true },
    { id: 'saturate_aura_field',              objective: 'custom' },
    { id: 'authorize_aura_expansion',         objective: null }
  ];

  // Old step ids the game migrates on load. A save that still carries them was
  // written by an older build.
  var LEGACY_ALIASES = {
    factory_level_2: 'establish_wet_sand_processing',
    reach_factory_tier_2: 'establish_wet_sand_processing',
    reach_fl3: 'establish_burnt_residue_processing',
    reach_factory_tier_3: 'establish_burnt_residue_processing',
    void_orb: 'investigate_anomaly',
    investigate_void_orb: 'investigate_anomaly',
    glyph_room_arrived: 'retrieve_void_orb',
    retrieve_glyph_orb: 'retrieve_void_orb',
    reach_fl4: 'establish_peak_energy',
    reach_factory_tier_5: 'establish_peak_energy',
    waypoint_2: 'secure_stratacore',
    stratacore_acquired: 'resume_factory_expansion',
    resume_factory_tier_5: 'resume_factory_expansion',
    synthesizer_intro: 'produce_auralite',
    aura_extraction: 'saturate_aura_field',
    factory_level_6: 'authorize_aura_expansion',
    reach_factory_tier_6: 'authorize_aura_expansion',
    boiler_arrived: 'boiler_ruins_arrived'
  };

  function stepIndex(id) {
    for (var i = 0; i < STEPS.length; i++) if (STEPS[i].id === id) return i;
    return -1;
  }

  function stepById(id) {
    var i = stepIndex(id);
    return i === -1 ? null : STEPS[i];
  }

  function story(store) {
    return (store && store.mods && store.mods.storyProgression) || null;
  }

  // The game rewrites old step ids on load, so every rule has to reason about
  // the migrated form — otherwise a save from an older build looks like it has
  // completed nothing at all, and the rules fire on phantom problems.
  function migrate(id) {
    return (typeof id === 'string' && LEGACY_ALIASES[id]) ? LEGACY_ALIASES[id] : id;
  }

  function currentStep(store) {
    var sp = story(store);
    if (!sp || typeof sp.currentStep !== 'string' || !sp.currentStep) return null;
    return migrate(sp.currentStep);
  }

  function completed(store) {
    var sp = story(store);
    if (!sp || !Array.isArray(sp.completedSteps)) return [];
    var out = [];
    sp.completedSteps.forEach(function (id) {
      var m = migrate(id);
      if (out.indexOf(m) === -1) out.push(m);
    });
    return out;
  }

  function isCompleted(store, id) {
    return completed(store).indexOf(id) !== -1;
  }

  // First step, in registration order, that has not been completed yet.
  function firstPending(store) {
    for (var i = 0; i < STEPS.length; i++) {
      if (!isCompleted(store, STEPS[i].id)) return STEPS[i];
    }
    return null;
  }

  // ---------------------------------------------------------------- rules ---
  // Each rule: detect(store) -> null | { severity, evidence, autofix }
  // fix(store) -> [{ path, from, to }] and mutates the store.

  var RULES = [
    {
      id: 'factory-cap-orphan',
      severity: 'critical',
      title: {
        en: 'Factory level is capped by a story step that is no longer active',
        ru: 'Уровень фабрики заблокирован сюжетным шагом, который уже не активен'
      },
      why: {
        en: 'A story step flagged blocksFactoryLevel pins store.factoryLevelCap to the level you had when it started, and is supposed to release it on completion. Here the cap survived: no active blocking step justifies it, so the factory can never rise above the cap and the story objective that asks for a higher tier can never be met.',
        ru: 'Шаг с флагом blocksFactoryLevel записывает в store.factoryLevelCap уровень на момент старта и обязан снять его при завершении. Здесь потолок остался висеть: ни один активный блокирующий шаг его не оправдывает, поэтому фабрика не может подняться выше него, а сюжетная цель, требующая следующий тир, становится невыполнимой.'
      },
      detect: function (store) {
        var cap = store.factoryLevelCap;
        if (cap === null || cap === undefined) return null;
        var current = currentStep(store);
        var step = current ? stepById(current) : null;
        // The cap is legitimate only while a blocking step is genuinely active.
        var justified = !!(step && step.blocksFactoryLevel && !isCompleted(store, current));
        if (justified) return null;
        return {
          evidence: [
            'store.factoryLevelCap = ' + cap,
            'currentStep = ' + (current === null ? 'null' : current),
            current && isCompleted(store, current)
              ? 'currentStep is already listed in completedSteps'
              : 'current step does not carry blocksFactoryLevel',
            'completedSteps = [' + completed(store).join(', ') + ']'
          ],
          autofix: true
        };
      },
      fix: function (store) {
        var from = store.factoryLevelCap;
        store.factoryLevelCap = null;
        return [{ path: 'store.factoryLevelCap', from: from, to: null }];
      }
    },

    {
      id: 'current-step-already-completed',
      severity: 'critical',
      title: {
        en: 'The active story step is already marked completed',
        ru: 'Активный сюжетный шаг уже помечен как завершённый'
      },
      why: {
        en: 'currentStep points at a step that is present in completedSteps. The step will never fire its completion handler again, so the story cannot advance past it on its own.',
        ru: 'currentStep указывает на шаг, который уже лежит в completedSteps. Обработчик завершения для него больше не сработает, и сюжет сам по себе дальше не двинется.'
      },
      detect: function (store) {
        var current = currentStep(store);
        if (!current) return null;
        if (!isCompleted(store, current)) return null;
        var next = firstPending(store);
        return {
          evidence: [
            'currentStep = ' + current,
            'that id also appears in completedSteps',
            'first unfinished step = ' + (next ? next.id : 'none — story is finished')
          ],
          autofix: true
        };
      },
      fix: function (store) {
        var sp = story(store);
        var from = sp.currentStep;
        var next = firstPending(store);
        // A manualTriggerOnly step is entered by the world, not by the story
        // runner, so the correct parked state is currentStep = null.
        var to = (next && !next.manualTriggerOnly) ? next.id : null;
        sp.currentStep = to;
        return [{ path: 'store.mods.storyProgression.currentStep', from: from, to: to }];
      }
    },

    {
      id: 'story-has-no-current-step',
      severity: 'critical',
      title: {
        en: 'Story has no active step while an auto-advancing step is still pending',
        ru: 'У сюжета нет активного шага, хотя следующий шаг должен запускаться автоматически'
      },
      why: {
        en: 'currentStep is empty, but the next unfinished step is not manualTriggerOnly, so nothing in the world will ever start it. Parking on null is only correct ahead of a step the world triggers itself.',
        ru: 'currentStep пуст, но следующий незавершённый шаг не помечен manualTriggerOnly — значит его никто не запустит. Пустой currentStep правомерен только перед шагом, который триггерит сам мир.'
      },
      detect: function (store) {
        var sp = story(store);
        if (!sp) return null;
        if (currentStep(store)) return null;
        var next = firstPending(store);
        if (!next || next.manualTriggerOnly) return null;
        return {
          evidence: [
            'currentStep = ' + (sp.currentStep === null ? 'null' : String(sp.currentStep)),
            'first unfinished step = ' + next.id + ' (auto-advancing)',
            'completedSteps = [' + completed(store).join(', ') + ']'
          ],
          autofix: true
        };
      },
      fix: function (store) {
        var sp = story(store);
        var from = sp.currentStep === undefined ? undefined : sp.currentStep;
        var next = firstPending(store);
        sp.currentStep = next.id;
        return [{ path: 'store.mods.storyProgression.currentStep', from: from, to: next.id }];
      }
    },

    {
      id: 'completed-steps-gap',
      severity: 'warning',
      title: {
        en: 'A story step was skipped over',
        ru: 'Сюжетный шаг оказался пропущен'
      },
      why: {
        en: 'A later step is completed while an earlier one is not. This is not always fatal, but it means part of the chain never ran — and any cap or unlock owned by the skipped step was never released. Left unfixed on purpose: filling the gap would silently mark content as done, which is your call, not the tool\'s.',
        ru: 'Более поздний шаг завершён, а более ранний — нет. Это не всегда фатально, но часть цепочки не отработала, и всё, что должен был снять пропущенный шаг, осталось висеть. Автопочинки нет намеренно: дозаполнение пропуска молча пометит контент пройденным — это решение за тобой, а не за инструментом.'
      },
      detect: function (store) {
        var gaps = [];
        var seenCompleted = false;
        for (var i = STEPS.length - 1; i >= 0; i--) {
          if (isCompleted(store, STEPS[i].id)) seenCompleted = true;
          else if (seenCompleted) gaps.push(STEPS[i].id);
        }
        if (!gaps.length) return null;
        return {
          evidence: [
            'unfinished steps that sit before finished ones: ' + gaps.reverse().join(', '),
            'completedSteps = [' + completed(store).join(', ') + ']'
          ],
          autofix: false
        };
      },
      fix: null
    },

    {
      id: 'legacy-step-ids',
      severity: 'info',
      title: {
        en: 'Save still carries step ids from an older build',
        ru: 'В сейве остались id шагов от старой версии игры'
      },
      why: {
        en: 'The game migrates these on load, so this is informational — but it tells you the save predates the current story ids, which is worth knowing when comparing it against a fresh one.',
        ru: 'Игра сама мигрирует их при загрузке, так что это справочная информация — но она говорит, что сейв старше текущих id шагов, и это стоит учитывать при сравнении со свежим сейвом.'
      },
      detect: function (store) {
        var sp = story(store);
        if (!sp) return null;
        // Deliberately reads the raw fields: every other rule sees the migrated
        // form, this one exists to report what is actually written on disk.
        var hits = [];
        if (typeof sp.currentStep === 'string' && LEGACY_ALIASES[sp.currentStep]) {
          hits.push('currentStep: ' + sp.currentStep + ' → ' + LEGACY_ALIASES[sp.currentStep]);
        }
        (Array.isArray(sp.completedSteps) ? sp.completedSteps : []).forEach(function (id) {
          if (LEGACY_ALIASES[id]) hits.push('completedSteps: ' + id + ' → ' + LEGACY_ALIASES[id]);
        });
        if (!hits.length) return null;
        return { evidence: hits, autofix: false };
      },
      fix: null
    },

    {
      id: 'legacy-blocking-field',
      severity: 'info',
      title: {
        en: 'Leftover field from the pre-cap blocking system',
        ru: 'Остаточное поле от старой системы блокировки'
      },
      why: {
        en: 'store.factoryLevelBlockingStepId is not read by any 0.5.x code — the cap moved to store.factoryLevelCap. Harmless, but it is a reliable fingerprint that this save passed through the version where the lock system changed.',
        ru: 'store.factoryLevelBlockingStepId не читается ни одной строчкой кода 0.5.x — блокировка переехала в store.factoryLevelCap. Вреда нет, но это надёжный признак, что сейв прошёл через версию, в которой менялась система блокировок.'
      },
      detect: function (store) {
        if (store.factoryLevelBlockingStepId === undefined) return null;
        return {
          evidence: ['store.factoryLevelBlockingStepId = ' + JSON.stringify(store.factoryLevelBlockingStepId)],
          autofix: true
        };
      },
      fix: function (store) {
        var from = store.factoryLevelBlockingStepId;
        delete store.factoryLevelBlockingStepId;
        return [{ path: 'store.factoryLevelBlockingStepId', from: from, to: '(removed)' }];
      }
    }
  ];

  // --------------------------------------------------------------- public ---

  function summarize(store, header) {
    var v = store.viability || {};
    var cap = store.factoryLevelCap;
    var res = store.resources || {};
    var artifacts = res.artifacts;
    return {
      world: (header && header.worldName) || (store.meta && store.meta.worldName) || '?',
      seed: (header && header.seed) || (store.meta && store.meta.seed) || '?',
      version: store.version || '?',
      createdVersion: store.createdVersion || '?',
      playTimeMs: (store.meta && store.meta.time) || (header && header.playTime) || 0,
      viabilityLevel: v.level === undefined ? null : v.level,
      factoryLevelCap: cap === undefined ? null : cap,
      effectiveLevel: (cap === null || cap === undefined)
        ? (v.level === undefined ? null : v.level)
        : Math.min(v.level === undefined ? cap : v.level, cap),
      currentStep: currentStep(store),
      completedSteps: completed(store),
      structures: Array.isArray(store.structures) ? store.structures.length : null,
      gold: res.gold === undefined ? null : res.gold,
      fluxite: res.fluxite === undefined ? null : res.fluxite,
      artifacts: (artifacts && typeof artifacts === 'object') ? artifacts.available : artifacts,
      peakEnergy: v.peakEnergy === undefined ? null : v.peakEnergy
    };
  }

  function analyze(store) {
    if (!store || typeof store !== 'object') {
      throw new Error('analyze() expects the decompressed save\'s store object');
    }
    var findings = [];
    RULES.forEach(function (rule) {
      var hit;
      try {
        hit = rule.detect(store);
      } catch (e) {
        // A malformed or future-version save must not take the whole page down;
        // a rule that cannot evaluate simply does not fire.
        return;
      }
      if (!hit) return;
      findings.push({
        id: rule.id,
        severity: rule.severity,
        title: rule.title,
        why: rule.why,
        evidence: hit.evidence || [],
        autofix: !!hit.autofix && typeof rule.fix === 'function'
      });
    });
    return findings;
  }

  // Applies the named fixes to `store` (mutating it) and returns the exact
  // list of field-level changes, so the UI can show a diff rather than a promise.
  function applyFixes(store, ids) {
    var changes = [];
    RULES.forEach(function (rule) {
      if (ids.indexOf(rule.id) === -1 || typeof rule.fix !== 'function') return;
      if (!rule.detect(store)) return; // already clean — never touch it twice
      rule.fix(store).forEach(function (c) {
        changes.push({ rule: rule.id, path: c.path, from: c.from, to: c.to });
      });
    });
    return changes;
  }

  return {
    STEPS: STEPS,
    LEGACY_ALIASES: LEGACY_ALIASES,
    RULES: RULES,
    stepIndex: stepIndex,
    firstPending: firstPending,
    summarize: summarize,
    analyze: analyze,
    applyFixes: applyFixes
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = SaveDoctor;
