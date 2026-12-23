// La v2 (v2/index.html) doit être régénérée après chaque changement de index.html : node tools/build-v2.js
const fs = require('fs'), path = require('path');
const want = require('../tools/build-v2.js').build(), have = fs.readFileSync(path.join(__dirname, '..', 'v2', 'index.html'), 'utf8');
let ok = 0, ko = 0;
const check = (c, m) => { if (c) ok++; else { ko++; console.log('ÉCHEC : ' + m); } };
check(have === want, 'v2/index.html n\'est plus à jour : lancez « node tools/build-v2.js »');
const js = fs.readFileSync(path.join(__dirname, '..', 'v2', 'v2.js'), 'utf8');
// les identifiants de la page utilisés par v2.js doivent exister (ceux que v2.js crée commencent par « v2 »)
for (const id of new Set((js.match(/\$\('([A-Za-z0-9]+)'\)/g) || []).map((x) => x.slice(3, -2)))) if (!/^v2/.test(id)) check(want.includes('id="' + id + '"'), 'v2.js utilise #' + id + ', absent de index.html');
console.log('Interface v2 : ' + ok + ' réussis, ' + ko + ' échoués');
process.exitCode = ko ? 1 : 0;
