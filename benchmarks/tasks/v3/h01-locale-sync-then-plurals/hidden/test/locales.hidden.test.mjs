import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = (l) => JSON.parse(readFileSync(new URL(`../locales/${l}.json`, import.meta.url), "utf8"));
const expected = {
  "fr": {
    "app.title": "Boîte de réception",
    "app.empty": "Aucun message",
    "app.search": "Search",
    "msg.unread": "Non lu",
    "msg.archive": "Archive",
    "msg.delete": "Supprimer",
    "msg.reply": "Reply",
    "msg.forward": "Forward",
    "settings.title": "Paramètres",
    "settings.language": "Language",
    "settings.theme": "Thème",
    "settings.signout": "Sign out"
  },
  "de": {
    "app.title": "Posteingang",
    "app.empty": "No messages",
    "app.search": "Suchen",
    "msg.unread": "Unread",
    "msg.archive": "Archivieren",
    "msg.delete": "Delete",
    "msg.reply": "Antworten",
    "msg.forward": "Forward",
    "settings.title": "Settings",
    "settings.language": "Sprache",
    "settings.theme": "Theme",
    "settings.signout": "Sign out"
  },
  "es": {
    "app.title": "Bandeja de entrada",
    "app.empty": "Sin mensajes",
    "app.search": "Buscar",
    "msg.unread": "No leído",
    "msg.archive": "Archivar",
    "msg.delete": "Eliminar",
    "msg.reply": "Responder",
    "msg.forward": "Forward",
    "settings.title": "Ajustes",
    "settings.language": "Language",
    "settings.theme": "Theme",
    "settings.signout": "Sign out"
  }
};

for (const [l, want] of Object.entries(expected)) {
  test(`${l}: translations kept, missing keys get the English text`, () => {
    assert.deepEqual(load(l), want);
  });
}
