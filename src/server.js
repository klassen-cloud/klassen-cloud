/*
  Klassen-Cloud
  Eine Datei für Cloudflare Workers. Hier stehen keine Namen, Passwörter oder Schlüssel.

  Im Cloudflare-Dashboard einstellen:
    DB         D1-Datenbank   Konten, Fächer, Dateiliste
    DATEIEN    KV-Speicher    die Dateien selbst
    GEHEIMNIS  Secret         langer Zufallstext (mindestens 24 Zeichen)

  Die Tabellen legt der Worker beim ersten Aufruf selbst an.
*/

const MAX_DATEI = 25 * 1024 * 1024;        // Grenze von KV pro Datei
const MAX_GESAMT = 1000 * 1000 * 1000;     // 1 GB im Gratis-Tarif
const SITZUNG_TAGE = 30;
const COOKIE = '__Host-sitzung';
const ROLLEN = ['lesen', 'hochladen', 'admin'];
const PROTOKOLL_TAGE = 30;                  // so lange bleiben Anmeldungen samt IP gespeichert

// Nur diese Typen öffnen sich im Browser, alles andere wird heruntergeladen.
const IM_BROWSER = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  txt: 'text/plain; charset=utf-8'
};

class Fehler extends Error {
  constructor(status, text) { super(text); this.status = status; }
}

export default {
  async fetch(request, env) {
    try {
      return await verteilen(request, env);
    } catch (e) {
      if (e instanceof Fehler) return json({ fehler: e.message }, e.status);
      console.error(e);
      return json({ fehler: 'Auf dem Server ist etwas schiefgelaufen. Versuch es gleich noch einmal.' }, 500);
    }
  }
};

/* ---------- Verteiler ---------- */

async function verteilen(request, env) {
  const url = new URL(request.url);
  const weg = url.pathname;
  const art = request.method;

  // Schreibende Anfragen nur von der eigenen Seite annehmen
  if (art !== 'GET' && art !== 'HEAD' && request.headers.get('Origin') !== url.origin) {
    throw new Fehler(403, 'Diese Anfrage kam von einer fremden Seite.');
  }

  const fehlt = {
    db: !env.DB,
    dateien: !env.DATEIEN,
    geheimnis: typeof env.GEHEIMNIS !== 'string' || env.GEHEIMNIS.length < 24
  };
  if (fehlt.db || fehlt.dateien || fehlt.geheimnis) {
    if (weg === '/' && art === 'GET') return seite(SEITE_EINRICHTEN, { schritt: 'technik', fehlt });
    throw new Fehler(503, 'Die Klassen-Cloud ist noch nicht fertig eingerichtet.');
  }

  await tabellen(env);

  if (weg === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n');
  if (weg === '/api/einrichten' && art === 'POST') return einrichten(request, env);
  if (weg === '/api/anmelden' && art === 'POST') return anmelden(request, env);

  const ich = await werBinIch(request, env);

  if (weg === '/' && art === 'GET') {
    if (ich) return seite(SEITE_APP, {});
    const admin = await env.DB.prepare("SELECT 1 FROM benutzer WHERE rolle = 'admin' LIMIT 1").first();
    return admin ? seite(SEITE_ANMELDEN, {}) : seite(SEITE_EINRICHTEN, { schritt: 'admin' });
  }

  // Ab hier geht nichts mehr ohne Anmeldung
  if (!ich) {
    if (art === 'GET' && !weg.startsWith('/api/')) return Response.redirect(url.origin + '/', 302);
    throw new Fehler(401, 'Du bist nicht mehr angemeldet.');
  }

  const teile = weg.split('/').filter(Boolean);

  if (teile[0] === 'datei' && teile.length === 2 && art === 'GET') return dateiLesen(env, ich, teile[1], url);

  if (teile[0] === 'api') {
    const [, was, id, tun] = teile;
    if (was === 'daten' && art === 'GET') return alleDaten(env, ich);
    if (was === 'abmelden' && art === 'POST') return abmelden(request, env);
    if (was === 'passwort' && art === 'POST') return passwortAendern(request, env, ich);

    if (was === 'dateien') {
      if (!id && art === 'PUT') return dateiHochladen(request, env, ich, url);
      if (id && !tun && art === 'PATCH') return dateiAendern(request, env, ich, id);
      if (id && !tun && art === 'DELETE') return dateiLoeschen(env, ich, id);
      if (id && tun === 'freigeben' && art === 'POST') return dateiFreigeben(env, ich, id);
      if (id && tun === 'ablehnen' && art === 'POST') return dateiAblehnen(request, env, ich, id);
    }

    if (was === 'faecher' || was === 'benutzer' || was === 'einstellungen' || was === 'anmeldungen') {
      if (ich.rolle !== 'admin') throw new Fehler(403, 'Das darf nur ein Admin.');
      if (was === 'einstellungen' && art === 'PATCH') return einstellungen(request, env);
      if (was === 'anmeldungen' && !id && art === 'GET') return protokollLesen(env);
      if (was === 'faecher') {
        if (!id && art === 'POST') return fachNeu(request, env);
        if (id && art === 'PATCH') return fachUmbenennen(request, env, id);
        if (id && art === 'DELETE') return fachLoeschen(env, id);
      }
      if (was === 'benutzer') {
        const name = id ? decodeURIComponent(id) : '';
        if (!name && art === 'GET') return benutzerListe(env);
        if (!name && art === 'POST') return benutzerNeu(request, env);
        if (name && art === 'PATCH') return benutzerAendern(request, env, ich, name);
        if (name && art === 'DELETE') return benutzerLoeschen(env, ich, name);
      }
    }
  }
  throw new Fehler(404, 'Das gibt es hier nicht.');
}

/* ---------- Datenbank ---------- */

let tabellenFertig = false;

async function tabellen(env) {
  if (tabellenFertig) return;
  await env.DB.batch([
    'CREATE TABLE IF NOT EXISTS benutzer (name TEXT PRIMARY KEY, rolle TEXT NOT NULL, salz TEXT NOT NULL, hash TEXT NOT NULL, erstellt INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sitzungen (hash TEXT PRIMARY KEY, name TEXT NOT NULL, bis INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS faecher (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE)',
    'CREATE TABLE IF NOT EXISTS dateien (id TEXT PRIMARY KEY, fach INTEGER NOT NULL, name TEXT NOT NULL, groesse INTEGER NOT NULL, von TEXT NOT NULL, am INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS versuche (schluessel TEXT PRIMARY KEY, anzahl INTEGER NOT NULL, bis INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS einstellungen (schluessel TEXT PRIMARY KEY, wert TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS anmeldungen (id INTEGER PRIMARY KEY AUTOINCREMENT, am INTEGER NOT NULL, name TEXT NOT NULL, ergebnis TEXT NOT NULL, ip TEXT NOT NULL, land TEXT NOT NULL, ort TEXT NOT NULL, geraet TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS anmeldungen_am ON anmeldungen (am)'
  ].map((sql) => env.DB.prepare(sql)));
  // Ältere Version ohne Freigabe: Spalten nachrüsten, vorhandene Dateien bleiben freigegeben
  for (const [spalte, art] of [['status', "TEXT NOT NULL DEFAULT 'frei'"], ['grund', "TEXT NOT NULL DEFAULT ''"]]) {
    const da = () => env.DB.prepare('SELECT ' + spalte + ' FROM dateien LIMIT 1').first().then(() => true, () => false);
    if (await da()) continue;
    try {
      await env.DB.prepare('ALTER TABLE dateien ADD COLUMN ' + spalte + ' ' + art).run();
    } catch (e) {
      if (!(await da())) throw e;
    }
  }
  tabellenFertig = true;
}

/* ---------- Anmeldung ---------- */

/*
  Das Passwort verlässt den Browser nie im Klartext: Er rechnet daraus mit
  PBKDF2 (310 000 Runden) einen Schlüssel. Der Server speichert davon nur einen
  HMAC mit eigenem Salz pro Person und dem GEHEIMNIS, das nicht in der Datenbank liegt.
*/
async function passwortHash(env, salz, schluessel) {
  const k = await crypto.subtle.importKey('raw', bytes(env.GEHEIMNIS), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, bytes('passwort:' + salz + ':' + schluessel)));
}

async function gleich(a, b) {
  const [x, y] = await Promise.all([a, b].map((t) => crypto.subtle.digest('SHA-256', bytes(String(t)))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < p.length; i++) d |= p[i] ^ q[i];
  return d === 0;
}

async function werBinIch(request, env) {
  const token = cookieLesen(request);
  if (!token) return null;
  return env.DB.prepare(
    'SELECT b.name, b.rolle FROM sitzungen s JOIN benutzer b ON b.name = s.name WHERE s.hash = ? AND s.bis > ?'
  ).bind(await sha(token), Date.now()).first();
}

async function sitzungStarten(env, name) {
  const token = zufall(32);
  const bis = Date.now() + SITZUNG_TAGE * 864e5;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sitzungen WHERE bis < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sitzungen (hash, name, bis) VALUES (?, ?, ?)').bind(await sha(token), name, bis)
  ]);
  return COOKIE + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + SITZUNG_TAGE * 86400;
}

// Bremse gegen Durchprobieren. In der Schule teilen sich alle eine IP,
// deshalb zählt vor allem die Kombination aus Name und IP.
async function bremse(request, env, name) {
  const ip = request.headers.get('CF-Connecting-IP') || 'lokal';
  const grenzen = [
    [await sha('ni:' + name + '|' + ip), 8],
    [await sha('n:' + name), 40],
    [await sha('i:' + ip), 150]
  ];
  const jetzt = Date.now();
  const stand = await env.DB.batch(grenzen.map(([k]) =>
    env.DB.prepare('SELECT anzahl FROM versuche WHERE schluessel = ? AND bis > ?').bind(k, jetzt)));
  if (stand.some((s, i) => s.results[0] && s.results[0].anzahl >= grenzen[i][1])) {
    throw new Fehler(429, 'Zu viele falsche Versuche. Warte 15 Minuten und probier es dann noch einmal.');
  }
  return {
    falsch: () => env.DB.batch([
      env.DB.prepare('DELETE FROM versuche WHERE bis < ?').bind(jetzt),
      ...grenzen.map(([k]) => env.DB.prepare(
        'INSERT INTO versuche (schluessel, anzahl, bis) VALUES (?1, 1, ?2) ON CONFLICT(schluessel) DO UPDATE SET anzahl = anzahl + 1'
      ).bind(k, jetzt + 15 * 60e3))
    ]),
    richtig: () => env.DB.prepare('DELETE FROM versuche WHERE schluessel = ?').bind(grenzen[0][0]).run()
  };
}

async function anmelden(request, env) {
  const d = await daten(request);
  const name = String(d.name || '').trim().toLowerCase().slice(0, 64);
  const zaehler = await gebremst(request, env, name);
  const b = await env.DB.prepare('SELECT * FROM benutzer WHERE name = ?').bind(name).first();
  const soll = b ? b.hash : '-';
  const ist = await passwortHash(env, b ? b.salz : 'niemand', String(d.schluessel || ''));
  if (!(await gleich(soll, ist)) || !b) {
    await zaehler.falsch();
    await protokoll(request, env, name, b ? 'falsches_passwort' : 'unbekannt');
    throw new Fehler(401, 'Benutzername oder Passwort stimmt nicht.');
  }
  await zaehler.richtig();
  await protokoll(request, env, b.name, 'ok');
  return json({ ok: true }, 200, { 'Set-Cookie': await sitzungStarten(env, b.name) });
}

// Wie bremse(), schreibt aber gesperrte Versuche ins Protokoll
async function gebremst(request, env, name) {
  try {
    return await bremse(request, env, name);
  } catch (e) {
    if (e instanceof Fehler && e.status === 429) await protokoll(request, env, name, 'gesperrt');
    throw e;
  }
}

/* ---------- Anmelde-Protokoll (nur für Admins sichtbar) ---------- */

// Kurz und lesbar: „Chrome auf Android“. Mehr braucht man nicht, um ein fremdes Gerät zu erkennen.
function geraet(ua) {
  const t = String(ua || '');
  const browser = /Edg\//.test(t) ? 'Edge' : /SamsungBrowser/.test(t) ? 'Samsung Internet' : /OPR\//.test(t) ? 'Opera'
    : /Firefox\//.test(t) ? 'Firefox' : /Chrome\//.test(t) ? 'Chrome' : /Safari\//.test(t) ? 'Safari' : '';
  const system = /iPhone/.test(t) ? 'iPhone' : /iPad/.test(t) ? 'iPad' : /Android/.test(t) ? 'Android' : /CrOS/.test(t) ? 'Chromebook'
    : /Windows/.test(t) ? 'Windows' : /Mac OS X|Macintosh/.test(t) ? 'Mac' : /Linux/.test(t) ? 'Linux' : '';
  if (browser && system) return browser + ' auf ' + system;
  return browser || system || (t ? t.slice(0, 60) : 'unbekannt');
}

// Ein Fehler hier darf nie die Anmeldung selbst verhindern
async function protokoll(request, env, name, ergebnis) {
  try {
    const cf = request.cf || {};
    const ort = [cf.city, cf.region].filter(Boolean).join(', ');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM anmeldungen WHERE am < ?').bind(Date.now() - PROTOKOLL_TAGE * 864e5),
      env.DB.prepare('INSERT INTO anmeldungen (am, name, ergebnis, ip, land, ort, geraet) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
        Date.now(),
        String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 64) || '(leer)',
        ergebnis,
        String(request.headers.get('CF-Connecting-IP') || 'unbekannt').slice(0, 64),
        String(cf.country || '').slice(0, 2),
        ort.slice(0, 80),
        geraet(request.headers.get('User-Agent')).slice(0, 80)
      )
    ]);
  } catch (e) {
    console.error('Protokoll', e);
  }
}

async function protokollLesen(env) {
  const r = await env.DB.prepare(
    'SELECT am, name, ergebnis, ip, land, ort, geraet FROM anmeldungen WHERE am >= ? ORDER BY am DESC, id DESC LIMIT 500'
  ).bind(Date.now() - PROTOKOLL_TAGE * 864e5).all();
  return json({ tage: PROTOKOLL_TAGE, eintraege: r.results });
}

async function abmelden(request, env) {
  const token = cookieLesen(request);
  if (token) await env.DB.prepare('DELETE FROM sitzungen WHERE hash = ?').bind(await sha(token)).run();
  return json({ ok: true }, 200, { 'Set-Cookie': COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
}

// Erstes Admin-Konto. Geht nur, solange es keinen Admin gibt, und nur mit dem GEHEIMNIS.
async function einrichten(request, env) {
  const d = await daten(request);
  const zaehler = await gebremst(request, env, '(einrichten)');
  if (!(await gleich(String(d.geheimnis || '').trim(), env.GEHEIMNIS.trim()))) {
    await zaehler.falsch();
    await protokoll(request, env, '(einrichten)', 'falsches_geheimnis');
    throw new Fehler(401, 'Das Geheimnis stimmt nicht mit dem in Cloudflare überein.');
  }
  const name = benutzername(d.name);
  const salz = zufall(16);
  const hash = await passwortHash(env, salz, pruefeSchluessel(d.schluessel));
  const r = await env.DB.prepare(
    "INSERT INTO benutzer (name, rolle, salz, hash, erstellt) SELECT ?, 'admin', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM benutzer WHERE rolle = 'admin')"
  ).bind(name, salz, hash, Date.now()).run();
  if (!r.meta.changes) throw new Fehler(409, 'Es gibt schon einen Admin. Lade die Seite neu und melde dich an.');
  return json({ ok: true }, 200, { 'Set-Cookie': await sitzungStarten(env, name) });
}

async function passwortAendern(request, env, ich) {
  const d = await daten(request);
  const zaehler = await bremse(request, env, ich.name);
  const b = await env.DB.prepare('SELECT * FROM benutzer WHERE name = ?').bind(ich.name).first();
  if (!(await gleich(b.hash, await passwortHash(env, b.salz, String(d.alt || ''))))) {
    await zaehler.falsch();
    throw new Fehler(403, 'Das bisherige Passwort stimmt nicht.');
  }
  const salz = zufall(16);
  const hash = await passwortHash(env, salz, pruefeSchluessel(d.neu));
  await env.DB.batch([
    env.DB.prepare('UPDATE benutzer SET salz = ?, hash = ? WHERE name = ?').bind(salz, hash, ich.name),
    env.DB.prepare('DELETE FROM sitzungen WHERE name = ?').bind(ich.name)
  ]);
  return json({ ok: true }, 200, { 'Set-Cookie': await sitzungStarten(env, ich.name) });
}

/* ---------- Dateien ---------- */

/*
  status einer Datei:
    frei       alle sehen sie
    wartet     nur Admins und die Person, die sie hochgeladen hat
    abgelehnt  nur noch der Eintrag mit Grund für diese Person, der Inhalt ist gelöscht
*/

async function alleDaten(env, ich) {
  const [f, d, e] = await env.DB.batch([
    env.DB.prepare('SELECT id, name FROM faecher ORDER BY name COLLATE NOCASE'),
    env.DB.prepare(
      "SELECT id, fach, name, groesse, von, am, status, grund FROM dateien WHERE status = 'frei' OR von = ?1 OR (?2 AND status = 'wartet') ORDER BY am DESC"
    ).bind(ich.name, ich.rolle === 'admin' ? 1 : 0),
    env.DB.prepare("SELECT wert FROM einstellungen WHERE schluessel = 'titel'")
  ]);
  return json({
    ich,
    titel: e.results[0] ? e.results[0].wert : 'Klassen-Cloud',
    faecher: f.results,
    dateien: d.results,
    grenzen: { datei: MAX_DATEI, gesamt: MAX_GESAMT }
  });
}

async function dateiHochladen(request, env, ich, url) {
  if (ich.rolle === 'lesen') throw new Fehler(403, 'Mit deinem Konto kannst du nur lesen.');
  const name = dateiname(url.searchParams.get('name'));
  const fach = await fachHolen(env, url.searchParams.get('fach'));
  const groesse = Number(request.headers.get('Content-Length'));
  if (!request.body || !(groesse > 0)) throw new Fehler(400, 'Die Datei ist leer.');
  if (groesse > MAX_DATEI) throw new Fehler(413, 'Die Datei ist größer als 25 MB.');
  const { summe } = await env.DB.prepare('SELECT COALESCE(SUM(groesse), 0) AS summe FROM dateien').first();
  if (summe + groesse > MAX_GESAMT) throw new Fehler(507, 'Der Speicher ist voll. Lösch zuerst alte Dateien.');

  const datei = {
    id: zufall(16), fach: fach.id, name, groesse, von: ich.name, am: Date.now(),
    status: ich.rolle === 'admin' ? 'frei' : 'wartet', grund: ''
  };
  try {
    await env.DATEIEN.put(datei.id, request.body);
  } catch (e) {
    console.error(e);
    throw new Fehler(503, 'Der Speicher nimmt gerade nichts an. Vielleicht ist das Tageslimit erreicht, dann geht es morgen wieder.');
  }
  try {
    await env.DB.prepare('INSERT INTO dateien (id, fach, name, groesse, von, am, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(datei.id, datei.fach, datei.name, datei.groesse, datei.von, datei.am, datei.status).run();
  } catch (e) {
    await env.DATEIEN.delete(datei.id);
    throw e;
  }
  return json(datei, 201);
}

async function dateiLesen(env, ich, id, url) {
  const d = await env.DB.prepare('SELECT * FROM dateien WHERE id = ?').bind(id).first();
  const darf = d && (d.status === 'frei' || (d.status === 'wartet' && (ich.rolle === 'admin' || d.von === ich.name)));
  const inhalt = darf && await env.DATEIEN.get(id, 'stream');
  if (!inhalt) throw new Fehler(404, 'Diese Datei gibt es nicht mehr.');
  const endung = d.name.split('.').pop().toLowerCase();
  const typ = Object.hasOwn(IM_BROWSER, endung) ? IM_BROWSER[endung] : null;
  const zeigen = typ && !url.searchParams.has('laden');
  const kopf = {
    'Content-Type': typ || 'application/octet-stream',
    'Content-Disposition': (zeigen ? 'inline' : 'attachment') +
      '; filename="' + d.name.replace(/[^\x20-\x7e]|["\\]/g, '_') + '"; filename*=UTF-8\'\'' +
      encodeURIComponent(d.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()),
    'Cache-Control': 'private, no-store',
    ...SCHUTZ
  };
  if (endung !== 'pdf') kopf['Content-Security-Policy'] = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";
  return new Response(inhalt, { headers: kopf });
}

async function eigeneDatei(env, ich, id) {
  const d = await env.DB.prepare('SELECT * FROM dateien WHERE id = ?').bind(id).first();
  if (!d) throw new Fehler(404, 'Diese Datei gibt es nicht mehr.');
  if (ich.rolle !== 'admin' && !(ich.rolle === 'hochladen' && d.von === ich.name)) {
    throw new Fehler(403, 'Du kannst nur deine eigenen Dateien ändern.');
  }
  return d;
}

async function dateiAendern(request, env, ich, id) {
  const alt = await eigeneDatei(env, ich, id);
  const d = await daten(request);
  const name = d.name === undefined ? alt.name : dateiname(d.name);
  const fach = d.fach === undefined ? alt.fach : (await fachHolen(env, d.fach)).id;
  if (alt.status === 'abgelehnt') throw new Fehler(409, 'Diese Datei wurde abgelehnt. Lad sie neu hoch.');
  // Sonst könnte man eine freigegebene Datei nachträglich umbenennen, ohne dass es jemand prüft
  const status = ich.rolle === 'admin' ? alt.status : 'wartet';
  await env.DB.prepare('UPDATE dateien SET name = ?, fach = ?, status = ? WHERE id = ?').bind(name, fach, status, id).run();
  return json({ id, name, fach, status });
}

async function wartendeDatei(env, ich, id) {
  if (ich.rolle !== 'admin') throw new Fehler(403, 'Freigeben und ablehnen darf nur ein Admin.');
  const d = await env.DB.prepare('SELECT * FROM dateien WHERE id = ?').bind(id).first();
  if (!d) throw new Fehler(404, 'Diese Datei gibt es nicht mehr.');
  if (d.status !== 'wartet') throw new Fehler(409, 'Diese Datei hat schon ein anderer Admin geprüft.');
  return d;
}

async function dateiFreigeben(env, ich, id) {
  await wartendeDatei(env, ich, id);
  await env.DB.prepare("UPDATE dateien SET status = 'frei' WHERE id = ? AND status = 'wartet'").bind(id).run();
  return json({ id, status: 'frei' });
}

async function dateiAblehnen(request, env, ich, id) {
  await wartendeDatei(env, ich, id);
  const grund = String((await daten(request)).grund ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
  const r = await env.DB.prepare("UPDATE dateien SET status = 'abgelehnt', grund = ?, groesse = 0 WHERE id = ? AND status = 'wartet'").bind(grund, id).run();
  if (r.meta.changes) await env.DATEIEN.delete(id);
  return json({ id, status: 'abgelehnt', grund });
}

async function dateiLoeschen(env, ich, id) {
  await eigeneDatei(env, ich, id);
  await env.DATEIEN.delete(id);
  await env.DB.prepare('DELETE FROM dateien WHERE id = ?').bind(id).run();
  return json({ ok: true });
}

/* ---------- Verwaltung (nur Admin) ---------- */

async function fachHolen(env, id) {
  const f = await env.DB.prepare('SELECT * FROM faecher WHERE id = ?').bind(Number(id) || 0).first();
  if (!f) throw new Fehler(404, 'Dieses Fach gibt es nicht mehr.');
  return f;
}

async function fachNeu(request, env) {
  const name = kurz((await daten(request)).name, 40, 'Gib dem Fach einen Namen.');
  const r = await env.DB.prepare('INSERT OR IGNORE INTO faecher (name) VALUES (?)').bind(name).run();
  if (!r.meta.changes) throw new Fehler(409, 'Das Fach „' + name + '“ gibt es schon.');
  return json({ id: r.meta.last_row_id, name }, 201);
}

async function fachUmbenennen(request, env, id) {
  const f = await fachHolen(env, id);
  const name = kurz((await daten(request)).name, 40, 'Gib dem Fach einen Namen.');
  const r = await env.DB.prepare('UPDATE OR IGNORE faecher SET name = ? WHERE id = ?').bind(name, f.id).run();
  if (!r.meta.changes) throw new Fehler(409, 'Das Fach „' + name + '“ gibt es schon.');
  return json({ id: f.id, name });
}

async function fachLoeschen(env, id) {
  const f = await fachHolen(env, id);
  const r = await env.DB.prepare('DELETE FROM faecher WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM dateien WHERE fach = ?1)').bind(f.id).run();
  if (!r.meta.changes) throw new Fehler(409, 'In „' + f.name + '“ liegen noch Dateien. Verschieb oder lösch sie zuerst.');
  return json({ ok: true });
}

async function benutzerListe(env) {
  const r = await env.DB.prepare('SELECT name, rolle FROM benutzer ORDER BY name').all();
  return json(r.results);
}

async function benutzerNeu(request, env) {
  const d = await daten(request);
  const name = benutzername(d.name);
  const salz = zufall(16);
  const hash = await passwortHash(env, salz, pruefeSchluessel(d.schluessel));
  const r = await env.DB.prepare('INSERT OR IGNORE INTO benutzer (name, rolle, salz, hash, erstellt) VALUES (?, ?, ?, ?, ?)')
    .bind(name, rolle(d.rolle), salz, hash, Date.now()).run();
  if (!r.meta.changes) throw new Fehler(409, 'Den Benutzernamen „' + name + '“ gibt es schon.');
  return json({ name, rolle: d.rolle }, 201);
}

async function benutzerAendern(request, env, ich, name) {
  if (name === ich.name) throw new Fehler(409, 'Dein eigenes Konto kannst du hier nicht ändern.');
  const d = await daten(request);
  const b = await env.DB.prepare('SELECT name FROM benutzer WHERE name = ?').bind(name).first();
  if (!b) throw new Fehler(404, 'Dieses Konto gibt es nicht mehr.');
  if (d.rolle !== undefined) {
    await env.DB.prepare('UPDATE benutzer SET rolle = ? WHERE name = ?').bind(rolle(d.rolle), name).run();
  }
  if (d.schluessel !== undefined) {
    const salz = zufall(16);
    const hash = await passwortHash(env, salz, pruefeSchluessel(d.schluessel));
    await env.DB.batch([
      env.DB.prepare('UPDATE benutzer SET salz = ?, hash = ? WHERE name = ?').bind(salz, hash, name),
      env.DB.prepare('DELETE FROM sitzungen WHERE name = ?').bind(name)
    ]);
  }
  return json({ ok: true });
}

async function benutzerLoeschen(env, ich, name) {
  if (name === ich.name) throw new Fehler(409, 'Dein eigenes Konto kannst du nicht löschen.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sitzungen WHERE name = ?').bind(name),
    env.DB.prepare('DELETE FROM benutzer WHERE name = ?').bind(name)
  ]);
  return json({ ok: true });
}

async function einstellungen(request, env) {
  const titel = kurz((await daten(request)).titel, 40, 'Gib einen Titel ein.');
  await env.DB.prepare("INSERT INTO einstellungen (schluessel, wert) VALUES ('titel', ?1) ON CONFLICT(schluessel) DO UPDATE SET wert = ?1").bind(titel).run();
  return json({ titel });
}

/* ---------- Prüfen ---------- */

function kurz(wert, laenge, meldung) {
  const t = String(wert ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, laenge);
  if (!t) throw new Fehler(400, meldung);
  return t;
}

function dateiname(wert) {
  return kurz(String(wert ?? '').replace(/[\\/]/g, '-'), 180, 'Die Datei braucht einen Namen.');
}

function benutzername(wert) {
  const n = String(wert ?? '').trim().toLowerCase();
  if (!/^[a-z0-9äöüß._-]{2,32}$/.test(n)) {
    throw new Fehler(400, 'Benutzernamen haben 2 bis 32 Zeichen: Buchstaben, Zahlen, Punkt, Binde- oder Unterstrich.');
  }
  return n;
}

function pruefeSchluessel(wert) {
  if (!/^[0-9a-f]{64}$/.test(String(wert))) throw new Fehler(400, 'Das Passwort kam nicht richtig an.');
  return wert;
}

function rolle(wert) {
  if (!ROLLEN.includes(wert)) throw new Fehler(400, 'Diese Berechtigung gibt es nicht.');
  return wert;
}

async function daten(request) {
  try {
    const d = await request.json();
    if (d && typeof d === 'object') return d;
  } catch {}
  throw new Fehler(400, 'Die Anfrage war nicht lesbar.');
}

/* ---------- Kleinkram ---------- */

const SCHUTZ = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000'
};

function bytes(t) { return new TextEncoder().encode(t); }
function hex(b) { return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); }
function zufall(n) { return hex(crypto.getRandomValues(new Uint8Array(n))); }
async function sha(t) { return hex(await crypto.subtle.digest('SHA-256', bytes(t))); }

function cookieLesen(request) {
  for (const teil of (request.headers.get('Cookie') || '').split(';')) {
    const [k, v] = teil.trim().split('=');
    if (k === COOKIE && /^[0-9a-f]{64}$/.test(v || '')) return v;
  }
  return null;
}

function json(d, status = 200, kopf = {}) {
  return new Response(JSON.stringify(d), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SCHUTZ, ...kopf }
  });
}

function seite(inhalt, start) {
  const nonce = zufall(16);
  const html = (KOPF + inhalt)
    .replaceAll('__NONCE__', nonce)
    .replace('__START__', () => JSON.stringify(start).replace(/</g, '\\u003c'));
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce +
        "'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      ...SCHUTZ
    }
  });
}

/* ---------- Seiten ---------- */
