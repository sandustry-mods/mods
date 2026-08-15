// Synthetic cases for rules that the two real saves do not exercise.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const SaveDoctor = require('./engine.js');

let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) console.log(`       expected ${JSON.stringify(expected)}\n       got      ${JSON.stringify(actual)}`);
}

const mk = (story, extra = {}) => ({
  viability: { level: 4 },
  factoryLevelCap: null,
  mods: { storyProgression: story },
  ...extra
});
const ids = store => SaveDoctor.analyze(store).map(f => f.id).sort();

// A healthy mid-game state must stay silent.
check('healthy save is clean',
  ids(mk({ currentStep: 'retrieve_void_orb', completedSteps: ['establish_wet_sand_processing', 'establish_burnt_residue_processing', 'investigate_anomaly'] })),
  []);

// Cap while its own blocking step is genuinely active — legitimate, not a bug.
check('active blocking step justifies the cap',
  ids(mk({ currentStep: 'investigate_anomaly', completedSteps: ['establish_wet_sand_processing', 'establish_burnt_residue_processing'] }, { factoryLevelCap: 4 })),
  []);

// Parked before a manualTriggerOnly step — correct null currentStep.
check('parked before manual-trigger step is clean',
  ids(mk({ currentStep: null, completedSteps: ['establish_wet_sand_processing', 'establish_burnt_residue_processing', 'investigate_anomaly', 'retrieve_void_orb', 'establish_peak_energy'] })),
  []);

// Fully finished story, nothing pending.
check('finished story is clean',
  ids(mk({ currentStep: null, completedSteps: SaveDoctor.STEPS.map(s => s.id) })),
  []);

// currentStep already in completedSteps.
const dupe = mk({ currentStep: 'investigate_anomaly', completedSteps: ['establish_wet_sand_processing', 'establish_burnt_residue_processing', 'investigate_anomaly'] });
check('detects self-completed current step', ids(dupe), ['current-step-already-completed']);
SaveDoctor.applyFixes(dupe, ['current-step-already-completed']);
check('  → advanced to next pending step', dupe.mods.storyProgression.currentStep, 'retrieve_void_orb');
check('  → clean after fix', ids(dupe), []);

// Null currentStep while an auto-advancing step is pending.
const stalled = mk({ currentStep: null, completedSteps: ['establish_wet_sand_processing', 'establish_burnt_residue_processing'] });
check('detects stalled story', ids(stalled), ['story-has-no-current-step']);
SaveDoctor.applyFixes(stalled, ['story-has-no-current-step']);
check('  → resumed at first pending step', stalled.mods.storyProgression.currentStep, 'investigate_anomaly');

// Fix must park on null when the next pending step is manualTriggerOnly.
const beforeManual = mk({ currentStep: 'establish_peak_energy', completedSteps: ['establish_wet_sand_processing', 'establish_burnt_residue_processing', 'investigate_anomaly', 'retrieve_void_orb', 'establish_peak_energy'] });
SaveDoctor.applyFixes(beforeManual, ['current-step-already-completed']);
check('parks on null ahead of manual-trigger step', beforeManual.mods.storyProgression.currentStep, null);

// Skipped step in the middle of the chain.
check('detects a gap in completedSteps',
  ids(mk({ currentStep: 'establish_peak_energy', completedSteps: ['establish_wet_sand_processing', 'investigate_anomaly', 'retrieve_void_orb'] })),
  ['completed-steps-gap']);

// Legacy ids from an older build. Rules must reason about the migrated form:
// currentStep glyph_room_arrived → retrieve_void_orb (a real, pending step, so
// the story is not "stalled"), and the completed pair leaves a genuine gap.
check('detects legacy step ids',
  ids(mk({ currentStep: 'glyph_room_arrived', completedSteps: ['factory_level_2', 'void_orb'] })),
  ['completed-steps-gap', 'legacy-step-ids']);

// A legacy id must not make an active blocking step look orphaned.
check('legacy id does not fake a cap orphan',
  ids(mk({ currentStep: 'void_orb', completedSteps: ['factory_level_2', 'reach_fl3'] }, { factoryLevelCap: 4 })),
  ['legacy-step-ids']);

// A save missing storyProgression entirely must not throw.
check('survives a save with no story data', ids({ viability: { level: 1 }, mods: {} }), []);
check('survives an almost empty store', ids({}), []);

console.log(failures ? `\n${failures} failing` : '\nall passing');
process.exit(failures ? 1 : 0);
