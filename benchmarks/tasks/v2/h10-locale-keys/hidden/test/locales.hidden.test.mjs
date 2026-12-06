import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const expected = {
  "en": {
    "cart.isEmpty": "Your cart is empty",
    "cart.title": "Cart",
    "checkout.confirm": "Confirm order",
    "checkout.pay": "Pay now",
    "nav.home": "Home"
  },
  "de": {
    "cart.isEmpty": "Ihr Warenkorb ist leer",
    "cart.title": "Warenkorb",
    "checkout.confirm": "Bestellung bestätigen",
    "checkout.pay": "Jetzt bezahlen",
    "nav.home": "Startseite"
  },
  "fr": {
    "cart.isEmpty": "Votre panier est vide",
    "cart.title": "Panier",
    "checkout.confirm": "Confirmer la commande",
    "checkout.pay": "Payer maintenant",
    "nav.home": "Accueil"
  },
  "es": {
    "cart.isEmpty": "Tu carrito está vacío",
    "cart.title": "Carrito",
    "checkout.confirm": "Confirmar pedido",
    "checkout.pay": "Pagar ahora",
    "nav.home": "Inicio"
  },
  "it": {
    "cart.isEmpty": "Il carrello è vuoto",
    "cart.title": "Carrello",
    "checkout.confirm": "Conferma ordine",
    "checkout.pay": "Paga ora",
    "nav.home": "Home"
  },
  "pt": {
    "cart.isEmpty": "Seu carrinho está vazio",
    "cart.title": "Carrinho",
    "checkout.confirm": "Confirmar encomenda",
    "checkout.pay": "Pagar agora",
    "nav.home": "Início"
  },
  "nl": {
    "cart.isEmpty": "Je winkelwagen is leeg",
    "cart.title": "Winkelwagen",
    "checkout.confirm": "Bestelling bevestigen",
    "checkout.pay": "Nu betalen",
    "nav.home": "Home"
  },
  "sv": {
    "cart.isEmpty": "Din varukorg är tom",
    "cart.title": "Varukorg",
    "checkout.confirm": "Bekräfta beställning",
    "checkout.pay": "Betala nu",
    "nav.home": "Hem"
  },
  "pl": {
    "cart.isEmpty": "Twój koszyk jest pusty",
    "cart.title": "Koszyk",
    "checkout.confirm": "Potwierdź zamówienie",
    "checkout.pay": "Zapłać teraz",
    "nav.home": "Strona główna"
  },
  "tr": {
    "cart.isEmpty": "Sepetiniz boş",
    "cart.title": "Sepet",
    "checkout.confirm": "Siparişi onayla",
    "checkout.pay": "Şimdi öde",
    "nav.home": "Ana sayfa"
  }
};

for (const [locale, want] of Object.entries(expected)) {
  test(locale, () => {
    const got = JSON.parse(readFileSync(new URL("../locales/" + locale + ".json", import.meta.url), "utf8"));
    assert.deepEqual(got, want);
  });
}
