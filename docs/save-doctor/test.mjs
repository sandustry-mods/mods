// Node test harness: runs the engine against real .save files.
//   node test.mjs <file.save> [more.save ...]
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SaveDoctor = require('./engine.js');

function parseSave(path) {
  const raw = readFileSync(path);
  let i = -1;
  for (let k = 0; k < raw.length - 1; k++) {
    if (raw[k] === 0x1f && raw[k + 1] === 0x8b) { i = k; break; }
  }
  if (i === -1) throw new Error('no gzip member found — not a Sandustry save?');
  return {
    header: JSON.parse(raw.subarray(0, i).toString('utf8')),
    body: JSON.parse(gunzipSync(raw.subarray(i)).toString('utf8'))
  };
}

for (const path of process.argv.slice(2)) {
  console.log('\n=== ' + path);
  const { header, body } = parseSave(path);
  const store = body.store;

  const s = SaveDoctor.summarize(store, header);
  console.log(`world "${s.world}" seed ${s.seed} | game ${s.version} (created ${s.createdVersion})`);
  console.log(`viability ${s.viabilityLevel} | cap ${s.factoryLevelCap} | effective tier ${s.effectiveLevel}`);
  console.log(`step: ${s.currentStep} | done: ${s.completedSteps.join(', ') || '—'}`);

  const findings = SaveDoctor.analyze(store);
  if (!findings.length) console.log('findings: none');
  findings.forEach(f => {
    console.log(`  [${f.severity}] ${f.id} — ${f.title.en}${f.autofix ? ' (autofixable)' : ' (manual)'}`);
    f.evidence.forEach(e => console.log('      · ' + e));
  });

  const fixable = findings.filter(f => f.autofix).map(f => f.id);
  if (fixable.length) {
    const changes = SaveDoctor.applyFixes(store, fixable);
    console.log('  applied:');
    changes.forEach(c => console.log(`      ${c.path}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`));
    const after = SaveDoctor.analyze(store);
    const left = after.filter(f => f.autofix);
    console.log('  re-scan: ' + (left.length ? left.map(f => f.id).join(', ') + ' STILL PRESENT' : 'no autofixable findings left'));
  }
}
