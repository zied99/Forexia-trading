#!/usr/bin/env node
/* Forexia v2 : fabrique v2/index.html à partir de index.html (une seule source pour le contenu).
 * La v2 garde tout le moteur (js/*.js, mêmes identifiants, mêmes données) et change la présentation :
 *   - <base href="../"> : les scripts, styles et liens de la page restent ceux de la racine ;
 *   - v2/v2.css (nouveau design) et v2/v2.js (barre latérale, tableau de bord, simulateur en étapes, palette Ctrl+K).
 * Usage : node tools/build-v2.js   (npm test vérifie que v2/index.html est à jour) */
'use strict';
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');

function build() {
  let h = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const ver = (h.match(/data-version="([^"]+)"/) || [])[1] || '0';
  const rep = (a, b) => { if (!h.includes(a)) throw new Error('build-v2 : repère introuvable dans index.html : ' + a); h = h.replace(a, b); };
  rep('<head>\n', '<head>\n  <base href="../">\n');
  rep('<title>Forexia Backtest</title>', '<title>Forexia · v2</title>');
  rep('<link rel="stylesheet" href="css/planview.css?v=' + ver + '">',
    '<link rel="stylesheet" href="css/planview.css?v=' + ver + '">\n' +
    '  <link rel="preconnect" href="https://fonts.googleapis.com">\n  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap">\n' +
    '  <link rel="stylesheet" href="v2/v2.css?v=' + ver + '">');
  rep('<body>', '<body class="v2">');
  rep('<script src="js/windows.js?v=' + ver + '"></script>', '<script src="js/windows.js?v=' + ver + '"></script>\n  <script src="v2/v2.js?v=' + ver + '"></script>');
  rep('<head>\n', '<head>\n  <!-- Fichier généré par tools/build-v2.js à partir de index.html : ne pas modifier à la main. -->\n');
  return h;
}

if (require.main === module) {
  fs.writeFileSync(path.join(root, 'v2', 'index.html'), build());
  console.log('v2/index.html régénéré.');
}
module.exports = { build };
