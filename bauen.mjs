// Setzt die Teile aus src/ zu einer einzigen Datei zusammen: dist/_worker.js
// Bei einem Fehler bricht der Bau ab, und online bleibt die alte Version.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const hier = (pfad) => new URL(pfad, import.meta.url);
const stopp = (text) => { console.error('\nFEHLER: ' + text + '\n'); process.exit(1); };

function lies(name) {
  if (!existsSync(hier('src/' + name))) stopp('src/' + name + ' fehlt. Wenn du die Datei umbenannt hast, ändere den Namen auch hier in bauen.mjs.');
  return readFileSync(hier('src/' + name), 'utf8').trimEnd();
}

function pruefen(code, name, art) {
  const r = spawnSync(process.execPath, ['--input-type=' + art, '--check'], { input: code, encoding: 'utf8' });
  if (r.status !== 0) stopp('Schreibfehler in ' + name + '\n' + r.stderr);
}

const SEITEN = { KOPF: 'kopf.html', SEITE_ANMELDEN: 'login.html', SEITE_EINRICHTEN: 'einrichten.html', SEITE_APP: 'app.html' };

let aus = lies('server.js') + '\n';
for (const [name, datei] of Object.entries(SEITEN)) {
  const text = lies(datei);
  if (text.includes('`') || text.includes('${')) stopp('src/' + datei + ' darf kein ` und kein ${ enthalten. Nimm normale Anführungszeichen und +.');
  for (const [, skript] of text.matchAll(/<script nonce="__NONCE__">([\s\S]*?)<\/script>/g)) {
    pruefen('async () => {' + skript.replace('__START__', '{}') + '}', 'src/' + datei, 'commonjs');
  }
  aus += '\nconst ' + name + ' = String.raw`' + text + '`;\n';
}
pruefen(aus, 'src/server.js', 'module');

mkdirSync(hier('dist/'), { recursive: true });
writeFileSync(hier('dist/_worker.js'), aus);
console.log('Fertig: dist/_worker.js (' + Math.round(aus.length / 1000) + ' KB)');
