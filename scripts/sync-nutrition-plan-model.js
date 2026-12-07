// Copies the app's src/js/nutrition-plan-model.js over src/nutrition/planModel.js.
// The two must stay byte-identical (one model, two repos):
//
//   node scripts/sync-nutrition-plan-model.js ../TrainingLog-mobile/src/js/nutrition-plan-model.js
'use strict';

const fs = require('fs');
const path = require('path');

const source = process.argv[2];
if (!source) {
  console.error('Usage: node scripts/sync-nutrition-plan-model.js <path to TrainingLog-mobile/src/js/nutrition-plan-model.js>');
  process.exit(1);
}
const target = path.join(__dirname, '..', 'src', 'nutrition', 'planModel.js');
fs.copyFileSync(source, target);
console.log('Wrote', path.relative(process.cwd(), target));
