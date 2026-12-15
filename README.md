# Klassen-Cloud

Passwortgeschützter Dateispeicher für Unterrichtsmaterial. Läuft auf Cloudflare Pages, die Konten liegen in einer D1-Datenbank und die Dateien in einem KV-Speicher.

## Wo ist was?

| Datei | Inhalt |
|---|---|
| `src/server.js` | Anmeldung, Rechte, Datenbank, Hochladen |
| `src/app.html` | Die Seite nach dem Anmelden: Regal, Dateiliste, Freigabe, Verwaltung |
| `src/login.html` | Anmeldeseite |
| `src/einrichten.html` | Ersteinrichtung |
| `src/kopf.html` | Farben, Schrift, Knöpfe und Hilfsfunktionen für alle Seiten |
| `bauen.mjs` | Setzt alles zu `dist/_worker.js` zusammen |

Farben änderst du in `src/kopf.html` ganz oben bei `:root`, die Ordnerfarben in `src/app.html` bei `FARBEN`.

## Etwas ändern

1. Einen eigenen Branch anlegen, zum Beispiel `neue-farben`.
2. In `src/` ändern und committen. `dist/` wird automatisch gebaut und gehört nicht ins Repo.
3. Einen Pull Request nach `main` öffnen.
4. Wenn er in `main` ist, baut Cloudflare die Seite neu und stellt sie online.

Bei einem Schreibfehler im Code bricht der Bau ab, und online bleibt die alte Version. Vor dem Hochladen kannst du das mit `npm run build` selbst prüfen.

## Auf dem eigenen Computer ausprobieren

Braucht Node.js ab Version 22.

```
npm start
```

Dann die Adresse öffnen, die im Terminal steht. Datenbank und Dateien sind dabei nur auf deinem Computer, mit der echten Seite hat das nichts zu tun. Das Geheimnis zum Einrichten ist dort `nur-zum-testen-auf-dem-eigenen-pc`.

## Regeln

- Keine Namen, Passwörter oder Schlüssel in den Code oder in Commits schreiben. Das echte `GEHEIMNIS` steht nur in Cloudflare.
- Wenn du eine Datei in `src/` umbenennst, ändere den Namen auch in `bauen.mjs`, sonst bricht der Bau ab.
- In den HTML-Dateien kein `` ` `` und kein `${` verwenden, sonst bricht der Bau ab.
- Text von Benutzern immer mit `el()` einsetzen, nie mit `innerHTML`. Sonst könnte jemand über einen Dateinamen Code einschleusen.
- Neue Spalten in der Datenbank in `tabellen()` nachrüsten, wie es dort bei `status` gemacht ist. Vorhandene Daten bleiben so erhalten.

## Einstellungen in Cloudflare

| Name | Art |
|---|---|
| `DB` | D1-Datenbank |
| `DATEIEN` | KV-Speicher |
| `GEHEIMNIS` | Secret, mindestens 24 Zeichen |

Build command: `npm run build`, Build output directory: `dist`
