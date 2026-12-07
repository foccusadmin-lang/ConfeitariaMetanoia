import { useState, useEffect, useMemo, useRef, createContext, useContext } from "react";
import { auth, db, googleProvider } from "./src/firebase.js";
import { onAuthStateChanged, signInWithPopup, signOut } from "firebase/auth";
import { doc, getDoc, getDocs, setDoc, deleteDoc, onSnapshot, collection, query, where, arrayUnion, runTransaction } from "firebase/firestore";
import QRCode from "qrcode";

const ADMIN_EMAIL = "wdgraficarapidacv@gmail.com";
const FABRICANTE_EMAIL = "nelcialves016@gmail.com";
const ESTOQUE_EMAIL = "evvuldconfeitaria@gmail.com";
const PRICE_REVENDA = 6.5;
const PRICE_CLIENTE = 12.0;
const RESELLER_THRESHOLD = 30;
const RESELLER_EXPIRY_DAYS = 30;
const RESELLER_MIN_ORDER_UNITS = 30;
// Custom brownie band ("cinta") service for resellers. The print price per
// band is only an example value from the owner — change it here.
const CINTA_ART_FIRST_FEE = 50;
const CINTA_ART_EXTRA_FEE = 35;
const CINTA_PRINT_UNIT = 0.38;
const CINTA_SIZE_LABEL = "200x40mm";
const INVEST_URL = "https://www.foccusinvest.com.br/registrar?ref=ABYGS-EVVULD";
const CINTA_MAX_FILE_BYTES = 700 * 1024; // base64 must fit in one Firestore doc (1MiB)
const RESELLER_PAYMENT_DAYS = 7;
const PIX_CNPJ = "68.400.396/0001-06";
const PIX_MERCHANT_NAME = "Confeitaria/EVVULD";
const PIX_MERCHANT_CITY = "Jandira";
const WHATSAPP_NUMBER = "5511965873079";
const CART_NUDGE_DELAY_MS = 5 * 60 * 1000;
const CART_NUDGE_MESSAGE = "Oi! Percebemos que você está há um tempinho com produtos no carrinho, mas ainda não finalizou o pedido. Está tudo bem? Precisando de ajuda, é só chamar aqui no chat que teremos o prazer de te auxiliar! 🧡";

const FLAVOR_COLORS = {
  "Maracujá": "#E8A23D",
  "Doce de Leite": "#B06B3A",
  "Ninho": "#D8C6A8",
  "Nutella": "#5B3A29",
  "Ninho com Nutella": "#8A5B3F",
  "Brigadeiro": "#3D2419",
};
// Fallback is FLAVOR_COLORS (a flat color block) for any flavor without a
// real product photo yet, e.g. a new one added later via Estoque.
const FLAVOR_IMAGES = {
  "Maracujá": "/produtos/maracuja.jpg",
  "Doce de Leite": "/produtos/doce-de-leite.jpg",
  "Ninho": "/produtos/ninho.jpg",
  "Nutella": "/produtos/nutella.jpg",
  "Ninho com Nutella": "/produtos/ninho-com-nutella.jpg",
  "Brigadeiro": "/produtos/brigadeiro.jpg",
};

const DEFAULT_PRODUCTS = Object.keys(FLAVOR_COLORS).map((flavor, i) => ({
  id: "p" + (i + 1),
  flavor,
  active: true,
}));

// Each product can carry its own prices (priceCliente / priceRevenda), edited
// by adm/fabricante; products without one fall back to the standard prices.
// Orders already placed keep the unit price they were sold at.
function productPrice(p, role) {
  const v = p ? (role === "revenda" ? p.priceRevenda : p.priceCliente) : null;
  if (typeof v === "number" && v > 0) return v;
  return role === "revenda" ? PRICE_REVENDA : PRICE_CLIENTE;
}
function parsePriceInput(txt) {
  const n = Number(String(txt).trim().replace(/[^\d,.-]/g, "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

const DEFAULT_STOCK = [
  { id: "i1", name: "Chocolate em gotas Harald Top meio amargo", qty: 40, unit: "kg", min: 10 },
  { id: "i2", name: "Chocolate em pó Sicao 50%", qty: 25, unit: "kg", min: 8 },
  { id: "i3", name: "Farinha de trigo", qty: 60, unit: "kg", min: 15 },
  { id: "i4", name: "Manteiga Friso", qty: 30, unit: "kg", min: 10 },
  { id: "i5", name: "Açúcar cristal", qty: 50, unit: "kg", min: 15 },
  { id: "i6", name: "Ovos", qty: 300, unit: "un", min: 60 },
  { id: "i7", name: "Sal", qty: 5, unit: "kg", min: 1 },
  { id: "i8", name: "Leite condensado", qty: 40, unit: "un", min: 10 },
  { id: "i9", name: "Creme de leite", qty: 40, unit: "un", min: 10 },
  { id: "i10", name: "Leite em pó Ninho", qty: 15, unit: "kg", min: 5 },
  { id: "i11", name: "Nutella", qty: 10, unit: "kg", min: 3 },
  { id: "i12", name: "Doce de leite", qty: 15, unit: "kg", min: 5 },
  { id: "i13", name: "Polpa de maracujá", qty: 8, unit: "kg", min: 3 },
];

const STATUS_FLOW = [
  "Pedido em análise",
  "Pedido recebido",
  "Pedido em produção",
  "Pedido concluído",
  "Pedido em transporte",
  "Pedido entregue",
];
const STATUS_CANCELLED = "Pedido cancelado";
// One colour per order status, used by the client's live banner and by the
// status badges in every panel: orange → yellow → blue → teal → purple →
// green, with red for cancelled.
const STATUS_COLORS = {
  "Pedido em análise": { fg: "#D9640B", bg: "#FDEBD6" },
  "Pedido recebido": { fg: "#A67C00", bg: "#FBF1C7" },
  "Pedido em produção": { fg: "#1F6FB5", bg: "#DCEBF8" },
  "Pedido concluído": { fg: "#0F8A7A", bg: "#D5F0EB" },
  "Pedido em transporte": { fg: "#6B49C2", bg: "#E8E0F7" },
  "Pedido entregue": { fg: "#2E7D1E", bg: "#E0F2D8" },
  "Pedido cancelado": { fg: "#C4281C", bg: "#FCE0DE" },
};
function statusColor(status) {
  return STATUS_COLORS[status] || { fg: "#444441", bg: "#F1EFE8" };
}

const PAYMENT_METHODS = ["Pix", "Cartão de crédito", "Cartão de débito", "Dinheiro"];

// Orders created by staff for people who never signed up have no e-mail.
// They get a stable pseudo e-mail (from the phone) so the rest of the app,
// which groups everything by o.email, keeps working.
const WALKIN_DOMAIN = "@sem-email.local";
// Brazilian phone mask while typing: (11) 91234-5678 (cell) or (11) 1234-5678.
function maskPhone(v) {
  const d = String(v || "").replace(/[^0-9]/g, "").slice(0, 11);
  if (d.length === 0) return "";
  if (d.length <= 2) return "(" + d;
  if (d.length <= 6) return "(" + d.slice(0, 2) + ") " + d.slice(2);
  if (d.length <= 10) return "(" + d.slice(0, 2) + ") " + d.slice(2, 6) + (d.length > 6 ? "-" + d.slice(6) : "");
  return "(" + d.slice(0, 2) + ") " + d.slice(2, 7) + "-" + d.slice(7);
}
function isWalkInEmail(email) { return typeof email === "string" && email.endsWith(WALKIN_DOMAIN); }
function orderWho(o) {
  if (o.customerName) return o.customerName;
  if (isWalkInEmail(o.email)) return "Cliente sem cadastro";
  return o.email;
}
function toLocalInputValue(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
// Orders staff just created on this device: the creator doesn't need the
// "new order" bell for their own entry (other staff devices still ring).
const locallyCreatedOrderIds = new Set();

function fmtBRL(v) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}
// An order line is "<productId>" for a standard brownie or
// "<productId>#c" for one with the reseller's custom band (+ print fee).
function parseLineKey(key) {
  const custom = key.endsWith("#c");
  return { productId: custom ? key.slice(0, -2) : key, custom };
}
function itemLabel(it) {
  return `${it.qty}x ${it.flavor}${it.customBand ? " (cinta personalizada)" : ""}`;
}
// What one custom-band art costs to develop: the first design is
// CINTA_ART_FIRST_FEE, every other flavor of the same art is
// CINTA_ART_EXTRA_FEE. Reseller-supplied files cost nothing to develop.
function cintaCreationFees(existingArts, count, bandFees) {
  const baseExists = existingArts.some((a) => a.status !== "recusada");
  return Array.from({ length: count }, (_, i) => (!baseExists && i === 0 ? bandFees.first : bandFees.extra));
}
// Band fees are editable by adm/fabricante (stored in the shared
// "metanoia_settings" document); the constants above are the defaults.
const DEFAULT_CINTA_FEES = { print: CINTA_PRINT_UNIT, first: CINTA_ART_FIRST_FEE, extra: CINTA_ART_EXTRA_FEE };
const SettingsContext = createContext({ cintaFees: DEFAULT_CINTA_FEES, couriers: [] });
function useCintaFees() {
  return useContext(SettingsContext).cintaFees;
}
function useCouriers() {
  return useContext(SettingsContext).couriers || [];
}
function mergeSettings(raw) {
  const pos = (v, d) => (typeof v === "number" && v >= 0 && Number.isFinite(v) ? v : d);
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    cintaFees: {
      print: pos(r.cintaPrintUnit, DEFAULT_CINTA_FEES.print),
      first: pos(r.cintaArtFirstFee, DEFAULT_CINTA_FEES.first),
      extra: pos(r.cintaArtExtraFee, DEFAULT_CINTA_FEES.extra),
    },
    couriers: Array.isArray(r.couriers) ? r.couriers.filter((c) => c && c.id && c.phone) : [],
  };
}
function fileToCompressedDataURL(file, maxW = 480, quality = 0.6) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        const scale = Math.min(1, maxW / img.width);
        const canvas = document.createElement("canvas");
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff"; // transparent PNGs would otherwise turn black in JPEG
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
function daysAgo(dateStr) {
  return (Date.now() - new Date(dateStr).getTime()) / (1000 * 60 * 60 * 24);
}

// ---------- Pix BR Code (EMV QR) ----------
// Builds the standard "copia e cola" string the Central Bank defines for
// Pix QR codes, so any banking app can scan or paste it. The amount is
// optional (omit for a reusable, amount-free QR); the key itself (not
// this payload) is what actually routes the payment.
function pixTlv(id, value) {
  return id + String(value.length).padStart(2, "0") + value;
}
function pixCrc16(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}
function pixSanitize(s, maxLen) {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\x20-\x7E]/g, "").slice(0, maxLen);
}
function buildPixPayload({ key, merchantName, merchantCity, amount, txid, description }) {
  const merchantInfo =
    pixTlv("00", "br.gov.bcb.pix") +
    pixTlv("01", key) +
    (description ? pixTlv("02", pixSanitize(description, 40)) : "");
  let payload =
    pixTlv("00", "01") +
    pixTlv("01", "12") +
    pixTlv("26", merchantInfo) +
    pixTlv("52", "0000") +
    pixTlv("53", "986") +
    (amount > 0 ? pixTlv("54", amount.toFixed(2)) : "") +
    pixTlv("58", "BR") +
    pixTlv("59", pixSanitize(merchantName, 25)) +
    pixTlv("60", pixSanitize(merchantCity, 15)) +
    pixTlv("62", pixTlv("05", (txid || "***").replace(/[^A-Za-z0-9]/g, "").slice(0, 25) || "***"));
  payload += "6304";
  return payload + pixCrc16(payload);
}
function buildPixCode(amount, txid) {
  return buildPixPayload({
    key: PIX_CNPJ.replace(/\D/g, ""),
    merchantName: PIX_MERCHANT_NAME,
    merchantCity: PIX_MERCHANT_CITY,
    amount,
    txid,
    description: "Doceria Metanoia",
  });
}
const SOCIAL_URL = "https://sites.google.com/view/portalevvuld/in%C3%ADcio";

async function shareApp() {
  const shareData = {
    title: "Confeitaria Metanoia",
    text: "Conheça a Confeitaria Metanoia — brownies artesanais que tem abençoado vidas através da *Associação EVVULD!*",
    url: window.location.origin + "/",
  };
  if (navigator.share) {
    try { await navigator.share(shareData); return; }
    catch (e) { if (e && e.name === "AbortError") return; }
  }
  try {
    await navigator.clipboard.writeText(shareData.text + " " + shareData.url);
    alert("Mensagem copiada! É só colar e enviar pra quem você quiser indicar.");
  } catch (e) {
    window.prompt("Copie a mensagem para indicar:", shareData.text + " " + shareData.url);
  }
}
function speakAlert(text) {
  try {
    if (!("speechSynthesis" in window)) return;
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "pt-BR";
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  } catch (e) {
    console.error("speech alert error", e);
  }
}
function timeGreeting() {
  const h = new Date().getHours();
  if (h < 12) return "bom dia";
  if (h < 18) return "boa tarde";
  return "boa noite";
}
// ---------- Alert sounds (fabricante/adm) ----------
// Staff can be told about a new order or a client calling in the chat either
// by a spoken message or by one of three bells. The bells are synthesized
// with Web Audio (no audio files). Browsers only play sound after the user
// has interacted with the page once, so the first click anywhere unlocks it.
let audioCtx = null;
function getAudioCtx() {
  try {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audioCtx = new AC();
    }
    if (audioCtx.state === "suspended") audioCtx.resume();
    return audioCtx;
  } catch (e) {
    return null;
  }
}
// partials: [frequency ratio, amplitude, decay seconds]; strikes: offsets of
// each hit within one ring; gap: seconds between rings.
const BELL_SOUNDS = [
  { id: 1, name: "Sino clássico", base: 523, partials: [[1, 1, 2.0], [2.0, 0.55, 1.6], [2.76, 0.4, 1.2], [5.4, 0.22, 0.8], [8.93, 0.1, 0.5]], strikes: [0], gap: 1.3 },
  { id: 2, name: "Sineta de balcão (ding-ding)", base: 1568, partials: [[1, 1, 0.9], [2.4, 0.4, 0.5], [4.1, 0.15, 0.3]], strikes: [0, 0.22], gap: 1.0 },
  { id: 3, name: "Sino grave", base: 196, partials: [[1, 1, 3.2], [2.0, 0.5, 2.4], [2.76, 0.35, 1.8], [4.2, 0.15, 1.0]], strikes: [0], gap: 2.0 },
];
function playBell(bellId, rings) {
  const ctx = getAudioCtx();
  if (!ctx) return;
  const bell = BELL_SOUNDS.find((b) => b.id === bellId) || BELL_SOUNDS[0];
  const t0 = ctx.currentTime + 0.05;
  for (let r = 0; r < rings; r++) {
    for (const offset of bell.strikes) {
      const t = t0 + r * bell.gap + offset;
      for (const [ratio, amp, decay] of bell.partials) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = bell.base * ratio;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.35 * amp, t + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + decay);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + decay + 0.05);
      }
    }
  }
}
function bellStorageKey(role) {
  return "metanoia_bell_" + role;
}
// On by default; the per-browser choice (localStorage, per role) wins.
function isBellEnabled(role) {
  try {
    const v = localStorage.getItem(bellStorageKey(role));
    return v === null ? true : v === "1";
  } catch (e) {
    return true;
  }
}
function setBellEnabled(role, enabled) {
  try {
    localStorage.setItem(bellStorageKey(role), enabled ? "1" : "0");
  } catch (e) {
    console.error("bell preference save error", e);
  }
}
function getSoundSettings(role) {
  try {
    const raw = localStorage.getItem("metanoia_sound_" + role);
    if (raw) {
      const o = JSON.parse(raw);
      return { mode: o.mode === "sino" ? "sino" : "voz", bell: [1, 2, 3].includes(o.bell) ? o.bell : 1 };
    }
  } catch (e) {
    /* fall through to defaults */
  }
  return { mode: "voz", bell: 1 };
}
function setSoundSettings(role, settings) {
  try {
    localStorage.setItem("metanoia_sound_" + role, JSON.stringify(settings));
  } catch (e) {
    console.error("sound preference save error", e);
  }
}
function alertMessage(kind) {
  return kind === "chat"
    ? `Olá, ${timeGreeting()}. Alguém está chamando você no chat.`
    : `Olá, ${timeGreeting()}. Você tem mais um pedido.`;
}
// True if any chat gained a message from a client since prevCounts (a map
// of client e-mail -> how many messages we had already seen).
function hasNewClientMessage(prevCounts, chats) {
  return chats.some((c) => (c.messages || []).slice(prevCounts[c.email] || 0).some((m) => m.from === "cliente"));
}
// kind: "order" (new order — bell rings 3x) or "chat" (client message — rings 1x)
function playAlert(role, kind) {
  const { mode, bell } = getSoundSettings(role);
  if (mode === "sino") playBell(bell, kind === "chat" ? 1 : 3);
  else speakAlert(alertMessage(kind));
}
function playConfirm(role) {
  const { mode, bell } = getSoundSettings(role);
  if (mode === "sino") playBell(bell, 1);
  else speakAlert("Campainha ativada! Você vai ser avisado de novos pedidos e de mensagens no chat.");
}

// Data lives in Firestore under the shared "metanoia" collection (matches
// the security rule /metanoia/{docId}). Products/resellers/stock are each
// one small document holding { items: [...] } — every viewer (client,
// fabricante, admin) reads and writes the same shared documents in real
// time. Orders get their OWN document per order (id "order_<orderId>",
// tagged kind:"order") instead of one big array: delivery-photo data URIs
// attached to each order would otherwise push a single combined document
// past Firestore's 1MB limit after a few dozen orders.
const STORAGE_KEYS = ["metanoia_products", "metanoia_resellers", "metanoia_stock", "metanoia_settings"];
const METANOIA_COLLECTION = "metanoia";
const ordersQueryRef = () => query(collection(db, METANOIA_COLLECTION), where("kind", "==", "order"));
const chatsQueryRef = () => query(collection(db, METANOIA_COLLECTION), where("kind", "==", "chat"));
const clientesQueryRef = () => query(collection(db, METANOIA_COLLECTION), where("kind", "==", "cliente"));
const clienteInfoQueryRef = () => query(collection(db, METANOIA_COLLECTION), where("kind", "==", "clienteinfo"));
const cintaArtsQueryRef = () => query(collection(db, METANOIA_COLLECTION), where("kind", "==", "cintaart"));

function docRef(key) {
  return doc(db, METANOIA_COLLECTION, key);
}
function orderDocRef(orderId) {
  return doc(db, METANOIA_COLLECTION, "order_" + orderId);
}
function stripKind(data) {
  const { kind, ...rest } = data;
  return rest;
}

async function loadAll() {
  const out = {};
  for (const k of STORAGE_KEYS) {
    try {
      const snap = await getDoc(docRef(k));
      out[k] = snap.exists() ? snap.data().items : null;
    } catch (e) {
      console.error("storage read error", k, e);
      out[k] = null;
    }
  }
  try {
    const snap = await getDocs(ordersQueryRef());
    out.metanoia_orders = snap.docs.map((d) => stripKind(d.data()));
  } catch (e) {
    console.error("orders read error", e);
    out.metanoia_orders = null;
  }
  try {
    const snap = await getDocs(chatsQueryRef());
    out.metanoia_chats = snap.docs.map((d) => stripKind(d.data()));
  } catch (e) {
    console.error("chats read error", e);
    out.metanoia_chats = null;
  }
  try {
    const snap = await getDocs(cintaArtsQueryRef());
    out.metanoia_cintaarts = snap.docs.map((d) => stripKind(d.data()));
  } catch (e) {
    console.error("cinta arts read error", e);
    out.metanoia_cintaarts = null;
  }
  return out;
}
async function save(key, value) {
  try {
    await setDoc(docRef(key), { items: value });
  } catch (e) {
    console.error("storage write error", e);
  }
}
// Writes only the given fields of the shared settings doc, leaving the others alone.
async function saveSettingsPatch(patch) {
  await setDoc(docRef("metanoia_settings"), { items: patch }, { merge: true });
}
function courierLabel(c, i) {
  return "Entregador " + String(i + 1).padStart(2, "0") + " - " + c.name;
}
async function saveOrder(order) {
  try {
    await setDoc(orderDocRef(order.id), { kind: "order", ...order });
  } catch (e) {
    console.error("order write error", order.id, e);
  }
}
// Real orders get a sequential number (Pedido 01, 02, 03…) from a counter
// document bumped inside a transaction, so two devices can never get the
// same number. Test orders (bell tests) are never numbered or counted, and
// numbers of deleted orders are not reused.
function counterDocRef() {
  return doc(db, METANOIA_COLLECTION, "metanoia_counter");
}
async function nextOrderNumber() {
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(counterDocRef());
    const n = (snap.exists() ? Number(snap.data().last) || 0 : 0) + 1;
    tx.set(counterDocRef(), { last: n });
    return n;
  });
}
async function assignOrderNumber(order) {
  if (order.isTest || order.number != null) return order;
  try {
    return { ...order, number: await nextOrderNumber() };
  } catch (e) {
    console.error("order number error", e);
    return order;
  }
}
async function saveOrderNumber(orderId, number) {
  await setDoc(orderDocRef(orderId), { number }, { merge: true });
}
// Devoluções / acerto: when staff visit a client (usually a consigned
// reseller) and take back what wasn't sold, the returned units are recorded
// per item, the order total is reduced by their value and the original total
// is kept so nothing is lost. Safe to redo: it always recomputes from the
// original total, and only the changed fields are merged into the document.
async function saveOrderReturns(order, returnedByIdx) {
  const items = order.items.map((it, i) => ({ ...it, returned: returnedByIdx[i] || 0 }));
  const originalTotal = order.originalTotal != null ? order.originalTotal : order.total;
  const returnedValue = items.reduce((s, it) => s + it.returned * it.unitPrice, 0);
  const returnedUnits = items.reduce((s, it) => s + it.returned, 0);
  const total = Math.max(0, Math.round((originalTotal - returnedValue) * 100) / 100);
  const prevUnits = order.returnedUnits || 0;
  const prevValue = order.returnedValue || 0;
  const patch = {
    items, total, originalTotal, returnedUnits, returnedValue,
    returnLog: [...(order.returnLog || []), { at: new Date().toISOString(), units: returnedUnits - prevUnits, value: returnedValue - prevValue }],
  };
  if (order.paymentType === "consignado" && Array.isArray(order.payments) && order.payments.length > 0) {
    const paid = order.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    patch.paymentStatus = paid >= total - 0.005 ? "pago" : "pendente";
  }
  await setDoc(orderDocRef(order.id), patch, { merge: true });
}
// Consignado pode ser pago de uma vez ou em parcelas (ex.: segunda e sexta).
// Cada recebimento fica em order.payments = [{ id, amount, at, note }] e o
// que falta é sempre total - recebido (o total já desconta as devoluções).
// Pedidos antigos marcados como "pago" sem histórico contam como quitados.
function paymentSummary(o) {
  const payments = Array.isArray(o.payments) ? o.payments : [];
  const legacyPaid = payments.length === 0 && o.paymentStatus === "pago";
  const paid = Math.round((legacyPaid ? o.total : payments.reduce((s, p) => s + (Number(p.amount) || 0), 0)) * 100) / 100;
  const balance = Math.max(0, Math.round((o.total - paid) * 100) / 100);
  return { payments, paid, balance, legacyPaid, partial: paid > 0 && balance > 0 };
}
async function saveOrderPayments(order, payments) {
  const paid = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const quitado = payments.length > 0 && paid >= order.total - 0.005;
  const last = payments.reduce((m, p) => (!m || new Date(p.at) > new Date(m) ? p.at : m), null);
  await setDoc(orderDocRef(order.id), { payments, paymentStatus: quitado ? "pago" : "pendente", paidAt: quitado ? last : null }, { merge: true });
}
// How an order is being paid, in one label (consignado wins over any method).
function paymentLabel(o) {
  if (o.paymentType === "consignado") return "Consignado";
  return o.paymentMethod || "";
}
const PAYMENT_COLORS = {
  "Pix": { fg: "#0B7A75", bg: "#D5F0EE" },
  "Cartão de crédito": { fg: "#1F6FB5", bg: "#DCEBF8" },
  "Cartão de débito": { fg: "#4B4FB8", bg: "#E1E2F7" },
  "Dinheiro": { fg: "#2E7D1E", bg: "#E0F2D8" },
  "Consignado": { fg: "#B35A00", bg: "#FDEBD6" },
};
function fmtOrderNo(o) {
  return o && o.number != null ? "Pedido " + String(o.number).padStart(2, "0") : "";
}
async function deleteOrderDoc(orderId) {
  try {
    await deleteDoc(orderDocRef(orderId));
  } catch (e) {
    console.error("order delete error", orderId, e);
  }
}
// One cadastro (pessoa física/jurídica) document per client, keyed by their
// own e-mail — a client must finish this before placing an order.
function clienteDocRef(email) {
  return doc(db, METANOIA_COLLECTION, "cliente_" + email);
}
// Dados de contato corrigidos pela equipe (nome, telefone, endereço), por
// e-mail do cliente. Têm prioridade sobre o que veio dos pedidos antigos.
function clienteInfoDocRef(email) {
  return doc(db, METANOIA_COLLECTION, "clienteinfo_" + email);
}
async function saveClienteInfo(email, info) {
  await setDoc(clienteInfoDocRef(email), { kind: "clienteinfo", email, ...info, updatedAt: new Date().toISOString() }, { merge: true });
  // keep the client's own cadastro in sync when one exists
  const snap = await getDoc(clienteDocRef(email));
  if (snap.exists()) {
    await setDoc(clienteDocRef(email), { nome: info.name, telefone: info.phone, endereco: info.address, updatedAt: new Date().toISOString() }, { merge: true });
  }
}
// Google Maps share link of the client's registered address (used when sending a delivery).
async function saveClienteMapsLink(email, mapsLink) {
  await setDoc(clienteInfoDocRef(email), { kind: "clienteinfo", email, mapsLink: mapsLink.trim(), updatedAt: new Date().toISOString() }, { merge: true });
}
async function saveCliente(email, data) {
  try {
    await setDoc(clienteDocRef(email), { kind: "cliente", email, ...data, updatedAt: new Date().toISOString() });
  } catch (e) {
    console.error("cliente save error", email, e);
  }
}
// Custom-band art requests: one small doc per art (cintaart_<id>) so staff
// can update status without rewriting a list, and each uploaded file (a
// logo or the reseller's own PDF/CDR) in its own doc (cintafile_<id>) so
// its base64 never counts against the art doc's 1MB limit.
function cintaArtDocRef(id) {
  return doc(db, METANOIA_COLLECTION, "cintaart_" + id);
}
function cintaFileDocRef(id) {
  return doc(db, METANOIA_COLLECTION, "cintafile_" + id);
}
async function saveCintaArt(art) {
  await setDoc(cintaArtDocRef(art.id), { kind: "cintaart", ...art, updatedAt: new Date().toISOString() });
}
async function deleteCintaArt(art) {
  try {
    await deleteDoc(cintaArtDocRef(art.id));
    for (const fid of [art.fileId, art.logoFileId]) {
      if (fid) await deleteDoc(cintaFileDocRef(fid));
    }
  } catch (e) {
    console.error("cinta art delete error", art.id, e);
  }
}
async function saveCintaFile(id, email, fileName, data) {
  await setDoc(cintaFileDocRef(id), { kind: "cintafile", email, fileName, data, createdAt: new Date().toISOString() });
}
async function downloadCintaFile(fileId, fallbackName) {
  const snap = await getDoc(cintaFileDocRef(fileId));
  if (!snap.exists()) { alert("Arquivo não encontrado."); return; }
  const { data, fileName } = snap.data();
  const a = document.createElement("a");
  a.href = data;
  a.download = fileName || fallbackName || "arquivo";
  a.click();
}
// One chat thread per client (keyed by their e-mail), visible and
// answerable at the same time from the fabricante and the adm panel.
function chatDocRef(email) {
  return doc(db, METANOIA_COLLECTION, "chat_" + email);
}
async function sendChatMessage(clientEmail, from, senderEmail, text) {
  try {
    await setDoc(
      chatDocRef(clientEmail),
      { kind: "chat", email: clientEmail, messages: arrayUnion({ from, email: senderEmail, text, at: new Date().toISOString() }), updatedAt: new Date().toISOString() },
      { merge: true }
    );
  } catch (e) {
    console.error("chat send error", clientEmail, e);
  }
}
// Subscribes to live changes on every key; onChange(key, items) fires
// whenever any viewer (this one included) writes a new value.
function subscribeAll(onChange) {
  const unsubs = STORAGE_KEYS.map((k) =>
    onSnapshot(
      docRef(k),
      (snap) => {
        if (snap.exists()) onChange(k, snap.data().items);
      },
      (e) => console.error("storage subscribe error", k, e)
    )
  );
  unsubs.push(
    onSnapshot(
      ordersQueryRef(),
      (snap) => onChange("metanoia_orders", snap.docs.map((d) => stripKind(d.data()))),
      (e) => console.error("orders subscribe error", e)
    )
  );
  unsubs.push(
    onSnapshot(
      chatsQueryRef(),
      (snap) => onChange("metanoia_chats", snap.docs.map((d) => stripKind(d.data()))),
      (e) => console.error("chats subscribe error", e)
    )
  );
  unsubs.push(
    onSnapshot(
      clienteInfoQueryRef(),
      (snap) => onChange("metanoia_clienteinfo", snap.docs.map((d) => stripKind(d.data()))),
      (e) => console.error("cliente info subscribe error", e)
    )
  );
  unsubs.push(
    onSnapshot(
      cintaArtsQueryRef(),
      (snap) => onChange("metanoia_cintaarts", snap.docs.map((d) => stripKind(d.data()))),
      (e) => console.error("cinta arts subscribe error", e)
    )
  );
  return () => unsubs.forEach((u) => u());
}

function downloadCSV(filename, rows) {
  const csv = rows.map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function printReport(title, rows) {
  const w = window.open("", "_blank");
  if (!w) return;
  const head = rows[0] || [];
  const body = rows.slice(1);
  w.document.write(`<html><head><title>${title}</title><style>
    body{font-family:sans-serif;padding:24px;color:#2C2C2A}
    h1{font-size:18px;margin-bottom:4px}
    p{color:#5F5E5A;font-size:12px;margin-top:0}
    table{width:100%;border-collapse:collapse;margin-top:16px}
    th,td{border:1px solid #D3D1C7;padding:6px 8px;font-size:12px;text-align:left}
    th{background:#F1EFE8}
  </style></head><body>
  <h1>${title}</h1><p>Confeitaria Metanoia — gerado em ${new Date().toLocaleString("pt-BR")}</p>
  <table><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead>
  <tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${c ?? ""}</td>`).join("")}</tr>`).join("")}</tbody>
  </table></body></html>`);
  w.document.close();
  w.print();
}

function Badge({ children, tone = "gray" }) {
  const tones = {
    gray: { bg: "#F1EFE8", fg: "#444441" },
    gold: { bg: "#FAEEDA", fg: "#633806" },
    rose: { bg: "#FBEAF0", fg: "#72243E" },
    red: { bg: "#FCEBEB", fg: "#791F1F" },
    green: { bg: "#EAF3DE", fg: "#27500A" },
  };
  const t = tones[tone];
  return (
    <span style={{ background: t.bg, color: t.fg, fontSize: 12, fontWeight: 600, padding: "3px 10px", borderRadius: 999, whiteSpace: "nowrap" }}>
      {children}
    </span>
  );
}

function Btn({ children, onClick, variant = "primary", style = {}, disabled }) {
  const base = {
    border: "none",
    borderRadius: 8,
    padding: "10px 18px",
    fontSize: 14,
    fontWeight: 600,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.5 : 1,
    transition: "transform .1s",
  };
  const variants = {
    primary: { background: "#C4577A", color: "#fff" },
    dark: { background: "#3D2419", color: "#F5E9DA" },
    ghost: { background: "transparent", color: "#3D2419", border: "1px solid #B4B2A9" },
    danger: { background: "#E24B4A", color: "#fff" },
  };
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      onMouseDown={(e) => (e.currentTarget.style.transform = "scale(0.97)")}
      onMouseUp={(e) => (e.currentTarget.style.transform = "scale(1)")}
      style={{ ...base, ...variants[variant], ...style }}
    >
      {children}
    </button>
  );
}

function Card({ children, style = {} }) {
  return (
    <div style={{ background: "#fff", border: "1px solid #E4E1D6", borderRadius: 14, padding: 18, ...style }}>
      {children}
    </div>
  );
}

const AVATAR_COLORS = ["#C4577A", "#5B3A29", "#0F6E56", "#185FA5", "#993C1D", "#3C3489"];
function avatarColor(email) {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = email.charCodeAt(i) + ((h << 5) - h);
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}
function initials(email) {
  const name = email.split("@")[0];
  return name.slice(0, 2).toUpperCase();
}
// photoURL viria de user.photoURL após um login real com o Google (Google Identity Services).
function Avatar({ email, photoURL, size = 36 }) {
  if (photoURL) {
    return (
      <img
        src={photoURL}
        alt={email}
        referrerPolicy="no-referrer"
        style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover", flexShrink: 0 }}
      />
    );
  }
  return (
    <div
      title={email}
      style={{
        width: size, height: size, borderRadius: "50%", background: avatarColor(email),
        color: "#fff", display: "flex", alignItems: "center", justifyContent: "center",
        fontSize: size * 0.4, fontWeight: 700, flexShrink: 0,
      }}
    >
      {initials(email)}
    </div>
  );
}

function CartIcon({ count, onClick }) {
  return (
    <button
      onClick={onClick}
      aria-label="Carrinho de compras"
      style={{
        position: "relative", border: "1px solid #E4E1D6", background: "#fff", borderRadius: 10,
        width: 40, height: 40, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer",
      }}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#3D2419" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="9" cy="21" r="1" />
        <circle cx="20" cy="21" r="1" />
        <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" />
      </svg>
      {count > 0 && (
        <span style={{
          position: "absolute", top: -6, right: -6, background: "#C4577A", color: "#fff",
          fontSize: 11, fontWeight: 700, borderRadius: 999, minWidth: 18, height: 18,
          display: "flex", alignItems: "center", justifyContent: "center", padding: "0 4px",
        }}>
          {count}
        </span>
      )}
    </button>
  );
}

function StatusBadge({ status }) {
  const c = statusColor(status);
  return (
    <span style={{ background: c.bg, color: c.fg, border: "1px solid " + c.fg + "55", fontSize: 12, fontWeight: 700, padding: "3px 10px", borderRadius: 999, whiteSpace: "nowrap" }}>
      {status}
    </span>
  );
}

// Shows how the order is paid (Pix, crédito, débito, dinheiro, consignado).
// Staff cards pass editable so an order with no recorded method can be set.
function PaymentBadge({ order, editable }) {
  const label = paymentLabel(order);
  if (order.isTest) return null;
  if (!label) {
    if (!editable) return <span style={{ fontSize: 12, color: "#8A7A63" }}>💳 pagamento não informado</span>;
    return (
      <select
        defaultValue=""
        aria-label="Definir forma de pagamento"
        onChange={async (e) => {
          const v = e.target.value;
          if (!v) return;
          if (v === "Consignado") {
            const due = new Date(order.date);
            due.setDate(due.getDate() + RESELLER_PAYMENT_DAYS);
            await setDoc(orderDocRef(order.id), { paymentType: "consignado", paymentStatus: "pendente", paymentDueDate: due.toISOString() }, { merge: true });
          } else {
            await setDoc(orderDocRef(order.id), { paymentMethod: v }, { merge: true });
          }
        }}
        style={{ fontSize: 12, padding: "3px 6px", borderRadius: 999, border: "1px dashed #C4577A", background: "#fff", color: "#8A7A63" }}
      >
        <option value="">💳 Definir pagamento…</option>
        {PAYMENT_METHODS.map((pm) => <option key={pm} value={pm}>{pm}</option>)}
        <option value="Consignado">Consignado (7 dias)</option>
      </select>
    );
  }
  const c = PAYMENT_COLORS[label] || { fg: "#444441", bg: "#F1EFE8" };
  return (
    <span style={{ background: c.bg, color: c.fg, border: "1px solid " + c.fg + "55", fontSize: 12, fontWeight: 700, padding: "3px 10px", borderRadius: 999, whiteSpace: "nowrap" }}>
      💳 {label}
    </span>
  );
}

// Staff edit of a client's contact data (name, phone, address). The e-mail is
// the client's identity and stays read-only. The name is also propagated to
// the client's orders so every order card shows it.
// Shows each order with the client's current contact data (edited by staff in
// "Editar dados") instead of the snapshot taken when the order was placed.
function applyClientInfos(orders, infos) {
  if (!infos || infos.length === 0) return orders;
  const byEmail = Object.fromEntries(infos.map((i) => [i.email, i]));
  return orders.map((o) => {
    const i = byEmail[o.email];
    if (!i) return o;
    return { ...o, customerName: i.name || o.customerName, whatsapp: i.phone || o.whatsapp, address: i.address || o.address, mapsLink: i.mapsLink || o.mapsLink };
  });
}

function ClientEditForm({ client, orders, onClose }) {
  const inputStyle = { padding: 8, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box", width: "100%" };
  const [name, setName] = useState(client.name || "");
  const [phone, setPhone] = useState(maskPhone(client.whatsapp));
  const [address, setAddress] = useState(client.address || "");
  const [mapsLink, setMapsLink] = useState(client.mapsLink || "");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  async function save() {
    if (!name.trim()) { setErr("Informe o nome."); return; }
    setErr(""); setSaving(true);
    try {
      await saveClienteInfo(client.email, { name: name.trim(), phone: phone.trim(), address: address.trim(), mapsLink: mapsLink.trim() });
      for (const o of orders.filter((x) => x.email === client.email)) {
        const patch = {};
        if (name.trim() && o.customerName !== name.trim()) patch.customerName = name.trim();
        if (phone.trim() && o.whatsapp !== phone.trim()) patch.whatsapp = phone.trim();
        if (address.trim() && o.address !== address.trim()) patch.address = address.trim();
        if (Object.keys(patch).length) await setDoc(orderDocRef(o.id), patch, { merge: true });
      }
      onClose();
    } catch (e) {
      console.error("client edit error", e);
      setErr("Não foi possível salvar. Tente de novo.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div style={{ marginTop: 10, borderTop: "1px solid #E4E1D6", paddingTop: 10 }}>
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 6 }}>Alterar dados do cliente{isWalkInEmail(client.email) ? "" : " (" + client.email + ")"}</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input placeholder="Nome" value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} />
        <input placeholder="Telefone/WhatsApp (00) 00000-0000" inputMode="tel" maxLength={15} value={phone} onChange={(e) => setPhone(maskPhone(e.target.value))} style={inputStyle} />
      </div>
      <input placeholder="Endereço" value={address} onChange={(e) => setAddress(e.target.value)} style={{ ...inputStyle, marginBottom: 8 }} />
      <input placeholder="Link do Google Maps do endereço (opcional) https://maps.app.goo.gl/..." value={mapsLink} onChange={(e) => setMapsLink(e.target.value)} style={{ ...inputStyle, marginBottom: 8 }} />
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 8 }}>{err}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <Btn disabled={saving} style={{ padding: "6px 14px", fontSize: 13 }} onClick={save}>{saving ? "Salvando…" : "Salvar dados"}</Btn>
        <Btn variant="ghost" style={{ padding: "6px 14px", fontSize: 13 }} onClick={onClose}>Cancelar</Btn>
      </div>
    </div>
  );
}

// Staff edit of an order's items after it was placed (e.g. already in
// production): change quantities, drop a flavor (qty 0) or add one. Prices of
// lines already in the order are kept; new lines use today's price for the
// order's profile. Returns (acerto) are preserved and the total recomputed.
function ItemsControl({ order, products }) {
  const [open, setOpen] = useState(false);
  const [qtys, setQtys] = useState({});
  const [adds, setAdds] = useState({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const inputStyle = { width: 56, padding: 4, borderRadius: 6, border: "1px solid #D3D1C7" };
  const standardIds = new Set(order.items.filter((it) => !it.customBand).map((it) => it.productId));
  const extras = products.filter((p) => !standardIds.has(p.id));

  function start() {
    setQtys(Object.fromEntries(order.items.map((it, i) => [i, String(it.qty)])));
    setAdds({});
    setErr("");
    setOpen(true);
  }
  const newItems = [
    ...order.items.map((it, i) => ({ ...it, qty: Number(qtys[i]) })),
    ...extras.filter((p) => Number(adds[p.id]) > 0).map((p) => ({ productId: p.id, flavor: p.flavor, qty: Number(adds[p.id]), unitPrice: productPrice(p, order.role) })),
  ];
  const valid = newItems.every((it) => Number.isInteger(it.qty) && it.qty >= (it.returned || 0));
  const kept = newItems.filter((it) => it.qty > 0 || (it.returned || 0) > 0);
  const newOriginal = Math.round(kept.reduce((s2, it) => s2 + it.qty * it.unitPrice, 0) * 100) / 100;
  const retValue = kept.reduce((s2, it) => s2 + (it.returned || 0) * it.unitPrice, 0);
  const newTotal = Math.max(0, Math.round((newOriginal - retValue) * 100) / 100);

  async function save() {
    if (!valid) { setErr("Quantidade inválida (use números inteiros e não menos que o já devolvido)."); return; }
    if (kept.length === 0) { setErr("O pedido precisa ter ao menos um item. Para cancelar, mude o status."); return; }
    setErr(""); setSaving(true);
    try {
      const patch = {
        items: kept,
        total: newTotal,
        itemsLog: [...(order.itemsLog || []), { at: new Date().toISOString(), from: order.total, to: newTotal }],
      };
      if (order.originalTotal != null || retValue > 0) {
        patch.originalTotal = newOriginal;
        patch.returnedValue = retValue;
        patch.returnedUnits = kept.reduce((s2, it) => s2 + (it.returned || 0), 0);
      }
      if (order.paymentType === "consignado" && Array.isArray(order.payments) && order.payments.length > 0) {
        const paid = order.payments.reduce((s2, p) => s2 + (Number(p.amount) || 0), 0);
        patch.paymentStatus = paid >= newTotal - 0.005 ? "pago" : "pendente";
      }
      await setDoc(orderDocRef(order.id), patch, { merge: true });
      setOpen(false);
    } catch (e) {
      console.error("items edit error", e);
      setErr("Não foi possível salvar. Tente de novo.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return <Btn variant="ghost" style={{ padding: "6px 12px", fontSize: 13, marginBottom: 8 }} onClick={start}>✏️ Alterar itens</Btn>;
  }
  return (
    <div style={{ border: "1px solid #E4E1D6", borderRadius: 10, padding: 10, marginBottom: 8, background: "#FBFAF6" }}>
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 8 }}>Alterar itens do pedido — zere a quantidade para retirar um sabor. Itens já no pedido mantêm o preço original.</div>
      {order.items.map((it, i) => (
        <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, marginBottom: 6, flexWrap: "wrap" }}>
          <input type="number" min={it.returned || 0} value={qtys[i] ?? ""} onChange={(e) => setQtys((q) => ({ ...q, [i]: e.target.value }))} style={inputStyle} />
          <span>Brownie {it.flavor}{it.customBand ? " (cinta personalizada)" : ""} — {fmtBRL(it.unitPrice)}</span>
          {(it.returned || 0) > 0 && <span style={{ color: "#C4577A", fontSize: 12 }}>↩ {it.returned} devolvido(s)</span>}
        </div>
      ))}
      {extras.length > 0 && (
        <>
          <div style={{ fontSize: 12, color: "#8A7A63", margin: "8px 0 6px" }}>Adicionar outros sabores ({order.role === "revenda" ? "preço revenda" : "preço cliente"}):</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 6, marginBottom: 8 }}>
            {extras.map((p) => (
              <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, border: "1px solid #D3D1C7", borderRadius: 8, padding: "4px 8px" }}>
                <span>{p.flavor} <span style={{ color: "#8A7A63", fontSize: 11 }}>{fmtBRL(productPrice(p, order.role))}</span></span>
                <input type="number" min={0} value={adds[p.id] || ""} onChange={(e) => setAdds((a) => ({ ...a, [p.id]: e.target.value }))} style={{ ...inputStyle, width: 48 }} />
              </div>
            ))}
          </div>
        </>
      )}
      <div style={{ fontSize: 13, marginBottom: 8 }}>
        Total: <b>{fmtBRL(newTotal)}</b>{newTotal !== order.total && <span style={{ color: "#8A7A63" }}> (era {fmtBRL(order.total)})</span>}
      </div>
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 8 }}>{err}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <Btn disabled={saving} style={{ padding: "6px 14px", fontSize: 13 }} onClick={save}>{saving ? "Salvando…" : "Salvar alterações"}</Btn>
        <Btn variant="ghost" style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => setOpen(false)}>Cancelar</Btn>
      </div>
      {(order.itemsLog || []).length > 0 && (
        <div style={{ fontSize: 11, color: "#8A7A63", marginTop: 8 }}>
          {order.itemsLog.map((l, i) => <div key={i}>Itens alterados em {new Date(l.at).toLocaleString("pt-BR")}: {fmtBRL(l.from)} → {fmtBRL(l.to)}</div>)}
        </div>
      )}
    </div>
  );
}

// Forward an order to the delivery person on WhatsApp: address (the client's
// registered one or one agreed for this delivery), items, values and payment.
const COURIER_PHONE_KEY = "metanoia_courier_phone";
const COURIER_ID_KEY = "metanoia_courier_id";
function readCourierPhone() {
  try { return localStorage.getItem(COURIER_PHONE_KEY) || ""; } catch (e) { return ""; }
}
function deliveryMessage(o, address, mapsLink) {
  const sm = paymentSummary(o);
  const lines = [];
  lines.push("🛵 *ENTREGA" + (o.number != null ? " — " + fmtOrderNo(o) : "") + "*");
  lines.push("");
  lines.push("*Cliente:* " + orderWho(o));
  if (o.whatsapp && o.whatsapp !== "-") lines.push("*Telefone:* " + o.whatsapp);
  lines.push("*Endereço:* " + (address || "(não informado)"));
  const link = (mapsLink || "").trim() || (address ? "https://maps.google.com/?q=" + encodeURIComponent(address) : "");
  if (link) lines.push("📍 *Mapa:* " + link);
  lines.push("");
  lines.push("*Itens:*");
  o.items.forEach((it) => {
    lines.push("• " + it.qty + "x " + it.flavor + (it.customBand ? " (cinta personalizada)" : "") + " — " + fmtBRL(it.unitPrice) + " = " + fmtBRL(it.qty * it.unitPrice));
  });
  lines.push("");
  lines.push("*Total:* " + fmtBRL(o.total));
  if (o.paymentType === "consignado") {
    lines.push("*Pagamento:* Consignado" + (o.paymentDueDate ? " (vence em " + new Date(o.paymentDueDate).toLocaleDateString("pt-BR") + ")" : ""));
    if (sm.paid > 0) lines.push("*Já recebido:* " + fmtBRL(sm.paid) + " · *Em aberto:* " + fmtBRL(sm.balance));
  } else {
    lines.push("*Pagamento:* " + (o.paymentMethod || "não informado"));
  }
  if (o.notes) lines.push("*Obs.:* " + o.notes);
  return lines.join("\n");
}
function DeliveryControl({ order }) {
  const placeholderAddr = !order.address || order.address === "Retirada / não informado" || order.address === "Pedido lançado manualmente";
  const [open, setOpen] = useState(false);
  const [useAgreed, setUseAgreed] = useState(placeholderAddr);
  const [agreed, setAgreed] = useState("");
  const couriers = useCouriers();
  const [courierId, setCourierId] = useState(() => { try { return localStorage.getItem(COURIER_ID_KEY) || ""; } catch (e) { return ""; } });
  const [phone, setPhone] = useState(readCourierPhone);
  const [mapsLink, setMapsLink] = useState(order.mapsLink || "");
  const [linkSaved, setLinkSaved] = useState(false);
  const [newName, setNewName] = useState("");
  const [savedMsg, setSavedMsg] = useState("");
  const [custom, setCustom] = useState(null);
  const [copied, setCopied] = useState(false);
  const address = useAgreed ? agreed.trim() : (placeholderAddr ? "" : order.address);
  const message = custom != null ? custom : deliveryMessage(order, address, mapsLink);
  const inputStyle = { padding: 6, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box" };

  function send() {
    const chosen = couriers.find((c) => c.id === courierId);
    const digits = (chosen ? chosen.phone : courierId === "outro" ? phone : "").replace(/[^0-9]/g, "");
    try { localStorage.setItem(COURIER_ID_KEY, courierId); localStorage.setItem(COURIER_PHONE_KEY, phone); } catch (e) { /* storage unavailable */ }
    const to = digits ? (digits.length <= 11 ? "55" + digits : digits) : "";
    window.open("https://wa.me/" + to + "?text=" + encodeURIComponent(message), "_blank", "noopener");
  }
  async function saveLink() {
    await saveClienteMapsLink(order.email, mapsLink);
    setLinkSaved(true);
    setTimeout(() => setLinkSaved(false), 3000);
  }
  async function saveCourier() {
    if (!newName.trim() || phone.replace(/[^0-9]/g, "").length < 10) { setSavedMsg("Informe o nome e o WhatsApp com DDD."); return; }
    const id = uid();
    await saveSettingsPatch({ couriers: [...couriers, { id, name: newName.trim(), phone }] });
    setCourierId(id); setNewName(""); setSavedMsg("Entregador salvo na lista!");
    setTimeout(() => setSavedMsg(""), 3000);
  }
  async function copy() {
    try { await navigator.clipboard.writeText(message); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch (e) { /* clipboard unavailable */ }
  }

  if (!open) {
    return <Btn variant="ghost" style={{ padding: "6px 12px", fontSize: 13, marginBottom: 8 }} onClick={() => setOpen(true)}>🛵 Enviar ao entregador</Btn>;
  }
  return (
    <div style={{ border: "1px solid #E4E1D6", borderRadius: 10, padding: 10, marginBottom: 8, background: "#FBFAF6" }}>
      <div style={{ fontWeight: 700, fontSize: 13, color: "#3D2419", marginBottom: 8 }}>Enviar ao entregador (WhatsApp)</div>
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 4 }}>Endereço da entrega:</div>
      <label style={{ display: "flex", gap: 6, alignItems: "flex-start", fontSize: 13, marginBottom: 4 }}>
        <input type="radio" checked={!useAgreed} disabled={placeholderAddr} onChange={() => { setUseAgreed(false); setMapsLink(order.mapsLink || ""); setCustom(null); }} style={{ marginTop: 3 }} />
        <span>Endereço cadastrado: <span style={{ color: "#5F5E5A" }}>{placeholderAddr ? "não informado" : order.address}</span></span>
      </label>
      <label style={{ display: "flex", gap: 6, alignItems: "flex-start", fontSize: 13, marginBottom: 6 }}>
        <input type="radio" checked={useAgreed} onChange={() => { setUseAgreed(true); setMapsLink(""); setCustom(null); }} style={{ marginTop: 3 }} />
        <span>Endereço combinado (diferente do cadastrado)</span>
      </label>
      {useAgreed && (
        <input placeholder="Rua, número, bairro, cidade, CEP" value={agreed} onChange={(e) => { setAgreed(e.target.value); setCustom(null); }} style={{ ...inputStyle, width: "100%", marginBottom: 8 }} />
      )}
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 4 }}>Link do Google Maps (opcional — cole o link curto de “Compartilhar” do Maps; vazio = o sistema gera pelo endereço):</div>
      <input placeholder="https://maps.app.goo.gl/..." value={mapsLink} onChange={(e) => { setMapsLink(e.target.value); setCustom(null); }} style={{ ...inputStyle, width: "100%", marginBottom: 8 }} />
      {!useAgreed && mapsLink.trim() && mapsLink.trim() !== (order.mapsLink || "") && (
        <div style={{ marginBottom: 8 }}>
          <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={saveLink}>💾 Salvar este link no cadastro do cliente</Btn>
          {linkSaved && <span style={{ fontSize: 12, color: "#27500A", marginLeft: 8 }}>Salvo!</span>}
        </div>
      )}
      {!useAgreed && order.mapsLink && mapsLink.trim() === order.mapsLink && <div style={{ fontSize: 12, color: "#27500A", marginBottom: 8 }}>✓ Link salvo no cadastro do cliente.</div>}
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 4 }}>Enviar para:</div>
      <select value={courierId} onChange={(e) => setCourierId(e.target.value)} style={{ ...inputStyle, marginBottom: 8, maxWidth: "100%" }}>
        <option value="">Escolher o contato no WhatsApp</option>
        {couriers.map((c, i) => <option key={c.id} value={c.id}>{courierLabel(c, i)} · {c.phone}</option>)}
        <option value="outro">Outro número…</option>
      </select>
      {couriers.length === 0 && courierId !== "outro" && (
        <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 8 }}>Nenhum entregador cadastrado ainda. Escolha “Outro número…” para cadastrar agora (ou use o menu 🛵 Entregadores).</div>
      )}
      {courierId === "outro" && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
          <input placeholder="(00) 00000-0000" inputMode="tel" maxLength={15} value={phone} onChange={(e) => setPhone(maskPhone(e.target.value))} style={{ ...inputStyle, width: 160 }} />
          <input placeholder="Nome (para salvar na lista)" value={newName} onChange={(e) => setNewName(e.target.value)} style={{ ...inputStyle, width: 200 }} />
          <Btn variant="ghost" style={{ padding: "6px 12px", fontSize: 12 }} onClick={saveCourier}>Salvar entregador</Btn>
          {savedMsg && <span style={{ fontSize: 12, color: "#27500A" }}>{savedMsg}</span>}
        </div>
      )}
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 4 }}>Mensagem (pode editar antes de enviar):</div>
      <textarea value={message} onChange={(e) => setCustom(e.target.value)} rows={10} style={{ ...inputStyle, width: "100%", fontFamily: "inherit", fontSize: 13, marginBottom: 8 }} />
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Btn style={{ padding: "6px 14px", fontSize: 13 }} onClick={send}>Enviar no WhatsApp</Btn>
        <Btn variant="ghost" style={{ padding: "6px 14px", fontSize: 13 }} onClick={copy}>{copied ? "Copiado!" : "Copiar mensagem"}</Btn>
        <Btn variant="ghost" style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => setOpen(false)}>Fechar</Btn>
      </div>
    </div>
  );
}

// Staff can correct the order's date/time (e.g. an order entered late). The
// first original date is kept; a consignado due date follows the new date.
function DateControl({ order }) {
  const [open, setOpen] = useState(false);
  const [val, setVal] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  async function save() {
    const d = new Date(val);
    if (isNaN(d.getTime())) { setErr("Data/hora inválida."); return; }
    setErr(""); setSaving(true);
    try {
      const patch = { date: d.toISOString(), originalDate: order.originalDate || order.date };
      if (order.paymentType === "consignado") {
        const due = new Date(d);
        due.setDate(due.getDate() + RESELLER_PAYMENT_DAYS);
        patch.paymentDueDate = due.toISOString();
      }
      await setDoc(orderDocRef(order.id), patch, { merge: true });
      setOpen(false);
    } finally {
      setSaving(false);
    }
  }
  if (!open) {
    return <Btn variant="ghost" style={{ padding: "6px 12px", fontSize: 13, marginBottom: 8 }} onClick={() => { setVal(toLocalInputValue(new Date(order.date))); setOpen(true); }}>📅 Alterar data</Btn>;
  }
  return (
    <div style={{ border: "1px solid #E4E1D6", borderRadius: 10, padding: 10, marginBottom: 8, background: "#FBFAF6" }}>
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 6 }}>
        Data do pedido (atual: {new Date(order.date).toLocaleString("pt-BR")}){order.paymentType === "consignado" ? " — o vencimento do consignado acompanha a nova data" : ""}
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <input type="datetime-local" value={val} onChange={(e) => setVal(e.target.value)} style={{ padding: 6, borderRadius: 8, border: "1px solid #D3D1C7" }} />
        <Btn disabled={saving} style={{ padding: "6px 12px", fontSize: 13 }} onClick={save}>{saving ? "Salvando…" : "Salvar data"}</Btn>
        <Btn variant="ghost" style={{ padding: "6px 12px", fontSize: 13 }} onClick={() => { setOpen(false); setErr(""); }}>Cancelar</Btn>
      </div>
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginTop: 6 }}>{err}</div>}
      {order.originalDate && <div style={{ fontSize: 11, color: "#8A7A63", marginTop: 6 }}>Data original: {new Date(order.originalDate).toLocaleString("pt-BR")}</div>}
    </div>
  );
}

// Compact payment state for consignado orders: pago / parcial / pendente + what is still open.
function PayStatusBadge({ order }) {
  const sm = paymentSummary(order);
  if (sm.balance <= 0.005) return <Badge tone="green">pago</Badge>;
  return <Badge tone="gold">{sm.partial ? "pago parcial" : "pagamento pendente"} · em aberto {fmtBRL(sm.balance)}</Badge>;
}

// Baixa de pagamentos do consignado: registra cada valor recebido (com data),
// mostra recebido / em aberto e o histórico.
function PaymentsControl({ order, onReceiveAll }) {
  const sm = paymentSummary(order);
  const [amount, setAmount] = useState("");
  const [day, setDay] = useState(() => toLocalInputValue(new Date()).slice(0, 10));
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const inputStyle = { padding: 6, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box" };

  async function addPayment() {
    const v = parsePriceInput(amount);
    if (!Number.isFinite(v) || v <= 0) { setErr("Informe o valor recebido."); return; }
    if (v > sm.balance + 0.005) { setErr("O valor é maior que o que está em aberto (" + fmtBRL(sm.balance) + ")."); return; }
    const at = new Date(day + "T12:00:00");
    if (isNaN(at.getTime())) { setErr("Data inválida."); return; }
    setErr(""); setSaving(true);
    try {
      await saveOrderPayments(order, [...sm.payments, { id: uid(), amount: v, at: at.toISOString(), note: note.trim() }]);
      setAmount(""); setNote("");
    } finally {
      setSaving(false);
    }
  }
  async function removePayment(id) {
    if (!window.confirm("Remover este recebimento do histórico?")) return;
    await saveOrderPayments(order, sm.payments.filter((p) => p.id !== id));
  }

  return (
    <div style={{ border: "1px solid #E4E1D6", borderRadius: 10, padding: 10, marginBottom: 8, background: "#FBFAF6" }}>
      <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "baseline", marginBottom: 6 }}>
        <span style={{ fontSize: 12, color: "#8A7A63" }}>Consignado · vence em {order.paymentDueDate ? new Date(order.paymentDueDate).toLocaleDateString("pt-BR") : "-"}</span>
        <PayStatusBadge order={order} />
      </div>
      <div style={{ display: "flex", gap: 18, flexWrap: "wrap", fontSize: 13, marginBottom: 8 }}>
        <div><div style={{ fontSize: 11, color: "#8A7A63" }}>Total</div><b>{fmtBRL(order.total)}</b></div>
        <div><div style={{ fontSize: 11, color: "#8A7A63" }}>Recebido</div><b style={{ color: "#27500A" }}>{fmtBRL(sm.paid)}</b></div>
        <div><div style={{ fontSize: 11, color: "#8A7A63" }}>Em aberto</div><b style={{ color: sm.balance > 0 ? "#C4394A" : "#27500A" }}>{fmtBRL(sm.balance)}</b></div>
      </div>
      {sm.balance > 0.005 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
          <input placeholder="Valor recebido (R$)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ ...inputStyle, width: 140 }} />
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} style={inputStyle} />
          <input placeholder="Obs. (opcional)" value={note} onChange={(e) => setNote(e.target.value)} style={{ ...inputStyle, flex: 1, minWidth: 110 }} />
          <Btn disabled={saving} style={{ padding: "6px 12px", fontSize: 13 }} onClick={addPayment}>{saving ? "Salvando…" : "Dar baixa"}</Btn>
          <Btn variant="ghost" style={{ padding: "6px 12px", fontSize: 13 }} onClick={() => { if (window.confirm("Registrar o saldo de " + fmtBRL(sm.balance) + " como recebido hoje?")) onReceiveAll(order.id); }}>Receber tudo</Btn>
        </div>
      )}
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 6 }}>{err}</div>}
      {sm.legacyPaid && <div style={{ fontSize: 12, color: "#8A7A63" }}>Pagamento total registrado antes do histórico por parcelas.</div>}
      {sm.payments.length > 0 && (
        <div style={{ fontSize: 12, color: "#5F5E5A" }}>
          <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 2 }}>Histórico de recebimentos</div>
          {[...sm.payments].sort((a, b) => new Date(a.at) - new Date(b.at)).map((p) => (
            <div key={p.id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span>{new Date(p.at).toLocaleDateString("pt-BR")}</span>
              <b>{fmtBRL(Number(p.amount) || 0)}</b>
              {p.note && <span style={{ color: "#8A7A63" }}>· {p.note}</span>}
              <button type="button" onClick={() => removePayment(p.id)} title="Remover recebimento" style={{ background: "none", border: "none", color: "#C4394A", cursor: "pointer", fontSize: 12, padding: 0 }}>remover</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// "Devolução / acerto" control used on staff order cards (fabricante + adm).
function ReturnsControl({ order }) {
  const [open, setOpen] = useState(false);
  const [vals, setVals] = useState({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  if (order.isTest || order.status === STATUS_CANCELLED) return null;

  const hasReturns = (order.returnedUnits || 0) > 0;
  const original = order.originalTotal != null ? order.originalTotal : order.total;
  const returnedNow = (it, i) => (vals[i] !== undefined ? vals[i] : String(it.returned || 0));
  const parsed = order.items.map((it, i) => Math.floor(Number(returnedNow(it, i)) || 0));
  const bad = order.items.some((it, i) => parsed[i] < 0 || parsed[i] > it.qty);
  const newValue = order.items.reduce((s, it, i) => s + parsed[i] * it.unitPrice, 0);
  const newTotal = Math.max(0, original - newValue);
  const sentUnits = order.items.reduce((s, it) => s + it.qty, 0);
  const newUnits = parsed.reduce((s, n) => s + n, 0);

  function start() {
    setVals({});
    setErr("");
    setOpen(true);
  }
  async function handleSave() {
    if (bad) { setErr("A quantidade devolvida não pode ser negativa nem maior que a enviada."); return; }
    setSaving(true);
    try {
      await saveOrderReturns(order, parsed);
      setOpen(false);
    } catch (e) {
      console.error("returns error", e);
      setErr("Não foi possível salvar. Tente de novo.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ marginTop: 8 }}>
      {hasReturns && (
        <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 6 }}>
          ↩ Devolvidos: <b>{order.returnedUnits} un.</b> · abatido <b>{fmtBRL(order.returnedValue || 0)}</b> do valor original {fmtBRL(original)} → <b style={{ color: "#3D2419" }}>a receber {fmtBRL(order.total)}</b>
        </div>
      )}
      {!open && <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={start}>↩ {hasReturns ? "Editar devolução / acerto" : "Devolução / acerto"}</Btn>}
      {open && (
        <div style={{ border: "1px dashed #C4577A", borderRadius: 10, padding: 12, background: "#FFF8FA" }}>
          <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 4 }}>Devolução / acerto</div>
          <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 10 }}>
            Informe quantos brownies de cada sabor voltaram (não vendidos). O valor deles é abatido do pedido.
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 8, marginBottom: 10 }}>
            {order.items.map((it, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 13, border: "1px solid #D3D1C7", borderRadius: 8, padding: "6px 8px", background: "#fff" }}>
                <span>
                  {it.flavor}{it.customBand ? " (cinta)" : ""}
                  <span style={{ color: "#8A7A63", fontSize: 12 }}> · enviados {it.qty}</span>
                </span>
                <input
                  type="number" min={0} max={it.qty}
                  value={returnedNow(it, i)}
                  onChange={(e) => setVals((v) => ({ ...v, [i]: e.target.value }))}
                  style={{ width: 56, padding: 4, borderRadius: 6, border: "1px solid " + (parsed[i] > it.qty || parsed[i] < 0 ? "#C4394A" : "#D3D1C7") }}
                  aria-label={"Devolvidos " + it.flavor}
                />
              </div>
            ))}
          </div>
          <div style={{ fontSize: 13, marginBottom: 8 }}>
            Enviados: <b>{sentUnits}</b> · Devolvidos: <b>{newUnits}</b> · Ficam com o cliente: <b>{sentUnits - newUnits}</b><br />
            Valor original {fmtBRL(original)} − devolução {fmtBRL(newValue)} = <b style={{ color: "#3D2419" }}>a receber {fmtBRL(newTotal)}</b>
          </div>
          {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 8 }}>{err}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <Btn disabled={saving} onClick={handleSave}>{saving ? "Salvando…" : "Salvar acerto"}</Btn>
            <Btn variant="ghost" onClick={() => setOpen(false)}>Cancelar</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

// Live status tracker shown at the top of the client/reseller panel. Orders
// come from a Firestore listener, so it updates by itself the moment the
// fabricante changes a status; a status that changes while the panel is open
// also pulses with an "atualizado" tag for a few seconds.
function OrderStatusBanner({ orders, onOpen }) {
  const [flashIds, setFlashIds] = useState({});
  const prev = useRef(null);
  const sig = orders.map((o) => o.id + "|" + o.status).join(",");
  useEffect(() => {
    const cur = Object.fromEntries(orders.map((o) => [o.id, o.status]));
    if (prev.current) {
      const changed = orders.filter((o) => prev.current[o.id] && prev.current[o.id] !== o.status).map((o) => o.id);
      if (changed.length) {
        setFlashIds((f) => ({ ...f, ...Object.fromEntries(changed.map((id) => [id, true])) }));
        setTimeout(() => setFlashIds((f) => { const n = { ...f }; changed.forEach((id) => delete n[id]); return n; }), 8000);
      }
    }
    prev.current = cur;
  }, [sig]);

  const DAY = 24 * 60 * 60 * 1000;
  const shown = orders.filter((o) => {
    if (o.status !== "Pedido entregue" && o.status !== STATUS_CANCELLED) return true;
    return o.statusUpdatedAt && Date.now() - new Date(o.statusUpdatedAt).getTime() < DAY;
  });
  if (shown.length === 0) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 18 }}>
      <style>{"@keyframes mtnPulse{0%{box-shadow:0 0 0 0 currentColor}70%{box-shadow:0 0 0 12px transparent}100%{box-shadow:0 0 0 0 transparent}}"}</style>
      {shown.map((o) => {
        const cancelled = o.status === STATUS_CANCELLED;
        const done = o.status === "Pedido entregue";
        const idx = STATUS_FLOW.indexOf(o.status);
        const accent = statusColor(o.status).fg;
        const pulse = statusColor(o.status).fg;
        return (
          <div
            key={o.id}
            style={{
              border: "2px solid " + accent, borderRadius: 14, padding: 14, background: statusColor(o.status).bg + "66",
              color: pulse, animation: flashIds[o.id] ? "mtnPulse 1.4s ease-out 5" : "none",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <div>
                <div style={{ fontSize: 12, color: "#8A7A63" }}>
                  {o.number != null ? fmtOrderNo(o) + " · " : "Seu pedido · "}{new Date(o.date).toLocaleString("pt-BR")}
                </div>
                <div style={{ fontSize: 20, fontWeight: 700, color: accent, fontFamily: "Georgia, serif" }}>
                  {cancelled ? "❌ " : done ? "✅ " : "🍫 "}{o.status}
                  {flashIds[o.id] && <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, background: accent, color: "#fff", borderRadius: 999, padding: "2px 8px", verticalAlign: "middle" }}>🔔 atualizado</span>}
                </div>
              </div>
              <Btn variant="ghost" style={{ padding: "4px 12px", fontSize: 12 }} onClick={onOpen}>Ver pedido</Btn>
            </div>
            {!cancelled && idx >= 0 && (
              <div style={{ display: "flex", gap: 4, marginTop: 12 }}>
                {STATUS_FLOW.map((st, i) => (
                  <div key={st} style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ height: 6, borderRadius: 999, background: i <= idx ? statusColor(st).fg : "#E5E1D6" }} />
                    <div style={{ fontSize: 10, marginTop: 4, textAlign: "center", color: i === idx ? accent : "#8A7A63", fontWeight: i === idx ? 700 : 400, lineHeight: 1.2 }}>
                      {st.replace("Pedido ", "")}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---- Install as app (PWA) ----
// The browser fires beforeinstallprompt early, usually before React mounts,
// so it is captured at module load and handed to whichever button is shown.
let deferredInstallPrompt = null;
const installListeners = new Set();
function notifyInstall() { installListeners.forEach((fn) => fn()); }
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    notifyInstall();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    notifyInstall();
  });
}
function isStandalone() {
  if (typeof window === "undefined") return false;
  return (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true;
}

function InstallButton() {
  const [, force] = useState(0);
  const [showHelp, setShowHelp] = useState(false);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    installListeners.add(fn);
    return () => installListeners.delete(fn);
  }, []);
  if (isStandalone()) return null;

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isIOS = /iphone|ipad|ipod/i.test(ua) || (/Macintosh/i.test(ua) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);

  async function handleClick() {
    if (deferredInstallPrompt) {
      const evt = deferredInstallPrompt;
      deferredInstallPrompt = null;
      evt.prompt();
      try { await evt.userChoice; } catch (e) { /* user dismissed */ }
      notifyInstall();
    } else {
      setShowHelp(true);
    }
  }

  return (
    <>
      <Btn variant="ghost" onClick={handleClick} title="Instalar o aplicativo no seu aparelho" style={{ padding: "6px 14px", fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#3D2419" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M5 20h14" />
        </svg>
        Instalar app
      </Btn>
      {showHelp && (
        <div
          onClick={() => setShowHelp(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(61,36,25,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ background: "#FAF4EC", borderRadius: 16, padding: 20, maxWidth: 360, width: "100%", boxShadow: "0 8px 30px rgba(0,0,0,.25)" }}>
            <div style={{ fontFamily: "Georgia, serif", fontSize: 20, fontWeight: 700, color: "#3D2419", marginBottom: 8 }}>Instalar o app Metanoia</div>
            {isIOS ? (
              <ol style={{ fontSize: 14, color: "#3D2419", paddingLeft: 20, lineHeight: 1.6, margin: "0 0 12px" }}>
                <li>Abra este site no <b>Safari</b>.</li>
                <li>Toque no botão <b>Compartilhar</b> (quadrado com seta para cima).</li>
                <li>Escolha <b>“Adicionar à Tela de Início”</b>.</li>
                <li>Toque em <b>Adicionar</b>.</li>
              </ol>
            ) : (
              <ol style={{ fontSize: 14, color: "#3D2419", paddingLeft: 20, lineHeight: 1.6, margin: "0 0 12px" }}>
                <li>Abra este site no <b>Chrome</b> ou <b>Edge</b>.</li>
                <li>Abra o menu do navegador (<b>⋮</b> ou <b>…</b>).</li>
                <li>Toque em <b>“Instalar app”</b> ou <b>“Adicionar à tela inicial”</b>.</li>
              </ol>
            )}
            <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 14 }}>O app abre em tela cheia, sem barra do navegador, e fica com o ícone na tela inicial.</div>
            <Btn style={{ width: "100%" }} onClick={() => setShowHelp(false)}>Entendi</Btn>
          </div>
        </div>
      )}
    </>
  );
}

function Header({ email, role, photoURL, onLogout }) {
  const roleLabel = {
    cliente: "Painel do cliente",
    revenda: "Painel de revenda",
    fabricante: "Painel do fabricante",
    estoque: "Controle de estoque",
    adm: "Painel administrativo",
  }[role];
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, flexWrap: "wrap", gap: 10 }}>
      <div>
        <div style={{ fontFamily: "Georgia, serif", fontSize: 22, color: "#3D2419", fontWeight: 700 }}>Metanoia</div>
        <div style={{ fontSize: 13, color: "#8A7A63" }}>{roleLabel}</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <Avatar email={email} photoURL={photoURL} size={32} />
        <span style={{ fontSize: 13, color: "#5F5E5A" }}>{email}</span>
        <Btn variant="ghost" onClick={shareApp} style={{ padding: "6px 14px", fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#3D2419" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
            <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" /><line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
          </svg>
          Indicar
        </Btn>
        <InstallButton />
        <Btn variant="ghost" onClick={onLogout} style={{ padding: "6px 14px", fontSize: 13 }}>Sair</Btn>
      </div>
    </div>
  );
}

// ---------- Login ----------
function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" style={{ flexShrink: 0 }}>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.5 29.3 35.5 24 35.5c-6.4 0-11.6-5.2-11.6-11.6S17.6 12.3 24 12.3c3 0 5.6 1.1 7.7 2.9l5.7-5.7C33.9 6.5 29.2 4.5 24 4.5 13.2 4.5 4.5 13.2 4.5 24S13.2 43.5 24 43.5 43.5 34.8 43.5 24c0-1.2-.1-2.4-.4-3.5z"/>
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.6 15.8 19 12.3 24 12.3c3 0 5.6 1.1 7.7 2.9l5.7-5.7C33.9 6.5 29.2 4.5 24 4.5c-7.5 0-14 4.2-17.7 10.2z"/>
      <path fill="#4CAF50" d="M24 43.5c5.1 0 9.7-1.9 13.2-5.1l-6.1-5.2c-2 1.5-4.5 2.3-7.1 2.3-5.3 0-9.7-3.5-11.3-8.3l-6.5 5C9.9 39.1 16.4 43.5 24 43.5z"/>
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.3-2.3 4.2-4.3 5.5l6.1 5.2C40.6 35.9 43.5 30.4 43.5 24c0-1.2-.1-2.4-.4-3.5z"/>
    </svg>
  );
}
function Login({ onLogin, loggingIn, loginError }) {
  return (
    <div style={{ minHeight: 480, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <Card style={{ width: 340, textAlign: "center" }}>
        <div style={{ fontFamily: "Georgia, serif", fontSize: 30, color: "#3D2419", fontWeight: 700, marginBottom: 2 }}>Metanoia</div>
        <div style={{ fontSize: 13, color: "#8A7A63", marginBottom: 22 }}>Adoçando a vida — brownies artesanais</div>
        {loginError && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 12 }}>{loginError}</div>}
        <Btn
          style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 10 }}
          disabled={loggingIn}
          onClick={onLogin}
        >
          <GoogleIcon />
          {loggingIn ? "Entrando…" : "Entrar com o Google"}
        </Btn>
        <div style={{ fontSize: 11, color: "#B4B2A9", marginTop: 14 }}>
          Login com sua conta Google de verdade. As contas de fabricante, estoque e adm abrem seus painéis automaticamente ao entrar.
        </div>
      </Card>
    </div>
  );
}

// ---------- Storefront (cliente / revenda) ----------
function DeliveryConfirm({ order, onConfirmDelivery }) {
  const [uploading, setUploading] = useState(false);
  const finalStatuses = ["Pedido entregue", STATUS_CANCELLED];
  if (finalStatuses.includes(order.status)) {
    if (order.deliveryPhoto) {
      return (
        <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 8 }}>
          <img src={order.deliveryPhoto} alt="Foto da entrega" style={{ width: 48, height: 48, borderRadius: 8, objectFit: "cover" }} />
          <span style={{ fontSize: 12, color: "#8A7A63" }}>Entrega confirmada com foto</span>
        </div>
      );
    }
    return null;
  }
  return (
    <div style={{ marginTop: 10, borderTop: "1px solid #E4E1D6", paddingTop: 10 }}>
      <label style={{ display: "inline-block" }}>
        <input
          type="file"
          accept="image/*"
          capture="environment"
          style={{ display: "none" }}
          disabled={uploading}
          onChange={async (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            setUploading(true);
            try {
              const dataUrl = await fileToCompressedDataURL(file);
              await onConfirmDelivery(order.id, dataUrl);
            } finally {
              setUploading(false);
            }
          }}
        />
        <span>
          <Btn variant="ghost" disabled={uploading} style={{ padding: "6px 14px", fontSize: 12 }}>
            {uploading ? "Enviando foto…" : "📷 Confirmar entrega com foto"}
          </Btn>
        </span>
      </label>
      <div style={{ fontSize: 11, color: "#B4B2A9", marginTop: 4 }}>
        Ao tirar a foto do produto recebido, o status muda automaticamente para "Pedido entregue".
      </div>
    </div>
  );
}

function CadastroForm({ onSave }) {
  const [tipo, setTipo] = useState("fisica");
  const [nome, setNome] = useState("");
  const [documento, setDocumento] = useState("");
  const [endereco, setEndereco] = useState("");
  const [telefone, setTelefone] = useState("");
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const docLabel = tipo === "fisica" ? "CPF" : "CNPJ";
  const docLen = tipo === "fisica" ? 11 : 14;
  const inputStyle = { padding: 8, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box", width: "100%" };

  async function handleSave() {
    const docDigits = documento.replace(/\D/g, "");
    if (!nome.trim() || !endereco.trim() || !telefone.trim()) { setErr("Preencha todos os campos."); return; }
    if (docDigits.length !== docLen) { setErr(`${docLabel} inválido — deve ter ${docLen} dígitos.`); return; }
    setErr("");
    setSaving(true);
    try {
      await onSave({ tipo, nome: nome.trim(), documento: docDigits, endereco: endereco.trim(), telefone: telefone.trim() });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card style={{ marginBottom: 18, background: "#FBEAF0" }}>
      <div style={{ fontWeight: 700, color: "#72243E", marginBottom: 4 }}>Complete seu cadastro</div>
      <div style={{ fontSize: 13, color: "#72243E", marginBottom: 14 }}>
        Para finalizar pedidos, precisamos dos seus dados de pessoa física ou jurídica.
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <Btn variant={tipo === "fisica" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => { setTipo("fisica"); setDocumento(""); setErr(""); }}>Pessoa física</Btn>
        <Btn variant={tipo === "juridica" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => { setTipo("juridica"); setDocumento(""); setErr(""); }}>Pessoa jurídica</Btn>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input placeholder={tipo === "fisica" ? "Nome completo" : "Razão social"} value={nome} onChange={(e) => setNome(e.target.value)} style={inputStyle} />
        <input placeholder={docLabel} value={documento} onChange={(e) => setDocumento(e.target.value)} style={inputStyle} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input placeholder="Endereço" value={endereco} onChange={(e) => setEndereco(e.target.value)} style={inputStyle} />
        <input placeholder="Telefone/WhatsApp (00) 00000-0000" inputMode="tel" maxLength={15} value={telefone} onChange={(e) => setTelefone(maskPhone(e.target.value))} style={inputStyle} />
      </div>
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 8 }}>{err}</div>}
      <Btn style={{ width: "100%" }} disabled={saving} onClick={handleSave}>{saving ? "Salvando…" : "Salvar cadastro"}</Btn>
    </Card>
  );
}

function SalesReportForm({ order, onSubmit }) {
  // A standard line and a custom-band line of the same flavor share a
  // productId, so lines are keyed by lineKey (falling back for old orders).
  const keyOf = (it) => it.lineKey || it.productId;
  const [vendidos, setVendidos] = useState(() => Object.fromEntries(order.items.map((it) => [keyOf(it), 0])));
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);

  async function handleSubmit() {
    for (const it of order.items) {
      const v = Number(vendidos[keyOf(it)]);
      if (!Number.isFinite(v) || v < 0 || v > it.qty) { setErr(`Quantidade vendida de ${it.flavor} deve ser entre 0 e ${it.qty}.`); return; }
    }
    setErr("");
    setSaving(true);
    try {
      await onSubmit(order.id, order.items.map((it) => {
        const v = Number(vendidos[keyOf(it)]) || 0;
        return { productId: it.productId, lineKey: keyOf(it), flavor: it.flavor, customBand: !!it.customBand, vendidos: v, restantes: it.qty - v };
      }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ marginTop: 10, borderTop: "1px solid #E4E1D6", paddingTop: 10 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: "#3D2419", marginBottom: 6 }}>Informe as vendas desse pedido</div>
      {order.items.map((it) => (
        <div key={keyOf(it)} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 13, marginBottom: 4 }}>
          <span>{it.flavor}{it.customBand ? " (cinta personalizada)" : ""} ({it.qty} un.)</span>
          <input
            type="number" min={0} max={it.qty}
            value={vendidos[keyOf(it)]}
            onChange={(e) => setVendidos((v) => ({ ...v, [keyOf(it)]: e.target.value }))}
            style={{ width: 64, padding: 6, borderRadius: 6, border: "1px solid #D3D1C7" }}
          />
        </div>
      ))}
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginTop: 4 }}>{err}</div>}
      <Btn style={{ marginTop: 8, width: "100%" }} disabled={saving} onClick={handleSubmit}>{saving ? "Enviando…" : "Enviar relatório de vendas"}</Btn>
    </div>
  );
}

// ---------- Chat ----------
function ChatThread({ messages, onSend, placeholder }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);

  async function handleSend() {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      await onSend(text.trim());
      setText("");
    } finally {
      setSending(false);
    }
  }

  return (
    <div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 360, overflowY: "auto", marginBottom: 10, padding: 2 }}>
        {(!messages || messages.length === 0) && <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhuma mensagem ainda.</div>}
        {(messages || []).map((m, i) => (
          <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: m.from === "cliente" ? "flex-end" : "flex-start" }}>
            <div style={{
              maxWidth: "80%", background: m.from === "cliente" ? "#C4577A" : "#F1EFE8",
              color: m.from === "cliente" ? "#fff" : "#3D2419",
              borderRadius: 12, padding: "8px 12px", fontSize: 13, whiteSpace: "pre-wrap", wordBreak: "break-word",
            }}>
              {m.text}
            </div>
            <div style={{ fontSize: 10, color: "#B4B2A9", marginTop: 2 }}>
              {m.from !== "cliente" ? `${m.from}${m.email ? " · " + m.email : ""} · ` : ""}{new Date(m.at).toLocaleString("pt-BR")}
            </div>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") handleSend(); }}
          placeholder={placeholder || "Digite sua mensagem…"}
          style={{ flex: 1, padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }}
        />
        <Btn disabled={sending} onClick={handleSend}>Enviar</Btn>
      </div>
    </div>
  );
}

function ChatPanel({ chats, orders, onSend }) {
  const [selected, setSelected] = useState(null);
  const sorted = [...chats].sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  const active = sorted.find((c) => c.email === selected) || sorted[0] || null;

  function clientWhatsapp(clientEmail) {
    const last = [...orders].filter((o) => o.email === clientEmail).sort((a, b) => new Date(b.date) - new Date(a.date))[0];
    return last && last.whatsapp ? last.whatsapp.replace(/\D/g, "") : null;
  }

  return (
    <div style={{ display: "grid", gridTemplateColumns: "220px 1fr", gap: 14 }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {sorted.length === 0 && <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhuma conversa ainda.</div>}
        {sorted.map((c) => {
          const last = c.messages && c.messages[c.messages.length - 1];
          const isActive = active && active.email === c.email;
          return (
            <button
              key={c.email}
              onClick={() => setSelected(c.email)}
              style={{
                textAlign: "left", padding: 8, borderRadius: 8, cursor: "pointer",
                border: "1px solid " + (isActive ? "#C4577A" : "#E4E1D6"),
                background: isActive ? "#FBEAF0" : "#fff",
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 13, color: "#3D2419" }}>{c.email}</div>
              <div style={{ fontSize: 11, color: "#8A7A63", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{last ? last.text : ""}</div>
            </button>
          );
        })}
      </div>
      <Card>
        {active ? (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, flexWrap: "wrap", gap: 8 }}>
              <div style={{ fontWeight: 700, color: "#3D2419" }}>{active.email}</div>
              {clientWhatsapp(active.email) && (
                <a href={`https://wa.me/55${clientWhatsapp(active.email)}`} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: "#27500A", fontWeight: 600 }}>
                  Abrir WhatsApp do cliente
                </a>
              )}
            </div>
            <ChatThread messages={active.messages} onSend={(text) => onSend(active.email, text)} />
          </div>
        ) : (
          <div style={{ fontSize: 13, color: "#8A7A63" }}>Selecione uma conversa.</div>
        )}
      </Card>
    </div>
  );
}

// ---------- Cinta personalizada (revenda) ----------
const CINTA_STATUS = {
  solicitada: { label: "aguardando criação da arte", tone: "gold" },
  em_analise: { label: "arte em análise", tone: "gold" },
  pronta: { label: "arte pronta", tone: "green" },
  recusada: { label: "arte recusada", tone: "red" },
};
function CintaArtInfo({ art }) {
  const st = CINTA_STATUS[art.status] || { label: art.status, tone: "gray" };
  return (
    <div style={{ fontSize: 12, color: "#8A7A63" }}>
      <Badge tone={st.tone}>{st.label}</Badge>{" "}
      {art.source === "criada" ? "Criada pela nossa equipe" : "Arte própria enviada"}
      {art.fee > 0 && <> · Desenvolvimento: {fmtBRL(art.fee)} ({art.feePaid ? "pago" : "pagamento pendente"})</>}
      {art.designerNote && <div style={{ marginTop: 2 }}>Recado da equipe: {art.designerNote}</div>}
    </div>
  );
}

function CintaPanel({ email, products, arts }) {
  const bandFees = useCintaFees();
  const inputStyle = { padding: 8, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box", width: "100%" };
  const myArts = arts.filter((a) => a.email === email).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const taken = new Set(myArts.filter((a) => a.status !== "recusada").map((a) => a.flavor));
  const available = products.filter((p) => p.active && !taken.has(p.flavor));

  const [mode, setMode] = useState("criar");
  const [brand, setBrand] = useState("");
  const [notes, setNotes] = useState("");
  const [logo, setLogo] = useState(null);
  const [picked, setPicked] = useState({});
  const [ownFlavor, setOwnFlavor] = useState("");
  const [ownFile, setOwnFile] = useState(null);
  const [sizeOk, setSizeOk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const pickedFlavors = available.filter((p) => picked[p.id]).map((p) => p.flavor);
  const fees = cintaCreationFees(myArts, pickedFlavors.length, bandFees);
  const totalFee = fees.reduce((s, f) => s + f, 0);

  async function submitCreate() {
    if (!brand.trim()) { setErr("Informe o nome da sua marca."); setMsg(""); return; }
    if (pickedFlavors.length === 0) { setErr("Escolha ao menos um sabor."); setMsg(""); return; }
    setErr(""); setMsg(""); setSaving(true);
    try {
      const now = new Date().toISOString();
      for (let i = 0; i < pickedFlavors.length; i++) {
        let logoFileId = null;
        if (logo) {
          logoFileId = uid();
          await saveCintaFile(logoFileId, email, `logo-${pickedFlavors[i]}.jpg`, logo);
        }
        await saveCintaArt({
          id: uid(), email, flavor: pickedFlavors[i], source: "criada", status: "solicitada",
          fee: fees[i], feePaid: false, brand: brand.trim(), notes: notes.trim(), logoFileId, createdAt: now,
        });
      }
      setMsg("Pedido de criação enviado! Nossa equipe vai desenvolver a arte e avisar quando estiver pronta.");
      setBrand(""); setNotes(""); setLogo(null); setPicked({});
    } catch (e) {
      console.error("cinta create error", e);
      setErr("Não foi possível enviar o pedido. Tente novamente.");
    } finally {
      setSaving(false);
    }
  }

  async function submitOwn() {
    if (!ownFlavor) { setErr("Escolha o sabor dessa arte."); setMsg(""); return; }
    if (!ownFile) { setErr("Selecione o arquivo da arte."); setMsg(""); return; }
    const lower = ownFile.name.toLowerCase();
    if (!lower.endsWith(".pdf") && !lower.endsWith(".cdr")) { setErr("Envie o arquivo em PDF ou CDR."); setMsg(""); return; }
    if (ownFile.size > CINTA_MAX_FILE_BYTES) {
      setErr(`Arquivo muito grande (máx. ${Math.round(CINTA_MAX_FILE_BYTES / 1024)} KB). Reduza o arquivo ou envie pelo chat/WhatsApp.`); setMsg(""); return;
    }
    if (!sizeOk) { setErr(`Confirme que o arquivo está na medida de ${CINTA_SIZE_LABEL}.`); setMsg(""); return; }
    setErr(""); setMsg(""); setSaving(true);
    try {
      const fileId = uid();
      await saveCintaFile(fileId, email, ownFile.name, await readFileAsDataURL(ownFile));
      await saveCintaArt({
        id: uid(), email, flavor: ownFlavor, source: "enviada", status: "em_analise",
        fee: 0, feePaid: false, fileId, fileName: ownFile.name, createdAt: new Date().toISOString(),
      });
      setMsg("Arte enviada! Nossa equipe vai analisar e te avisar se está tudo certo.");
      setOwnFlavor(""); setOwnFile(null); setSizeOk(false);
    } catch (e) {
      console.error("cinta upload error", e);
      setErr("Não foi possível enviar o arquivo. Tente novamente.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Card>
        <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 6 }}>Quero a minha cinta personalizada</div>
        <div style={{ fontSize: 13, color: "#5F5E5A", lineHeight: 1.5 }}>
          Seus brownies com a cinta da sua marca.
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            <li>Criação da arte: {fmtBRL(bandFees.first)} (primeiro sabor).</li>
            <li>Mesma arte com o nome de outro sabor: {fmtBRL(bandFees.extra)} cada, só pelo desenvolvimento.</li>
            <li>Com a arte pronta, você paga só {fmtBRL(bandFees.print)} por cinta impressa, somado ao valor de cada brownie — sem pagar o desenvolvimento de novo.</li>
            <li>Já tem a sua arte em boa resolução? Envie em PDF ou CDR ({CINTA_SIZE_LABEL}) para a nossa equipe analisar: sem custo de criação, só os {fmtBRL(bandFees.print)} por cinta.</li>
          </ul>
        </div>
      </Card>

      <Card>
        <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
          <Btn variant={mode === "criar" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => { setMode("criar"); setErr(""); setMsg(""); }}>Quero que criem a arte</Btn>
          <Btn variant={mode === "enviar" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => { setMode("enviar"); setErr(""); setMsg(""); }}>Já tenho a arte</Btn>
        </div>

        {available.length === 0 ? (
          <div style={{ fontSize: 13, color: "#8A7A63" }}>Todos os sabores já têm uma arte solicitada ou pronta.</div>
        ) : mode === "criar" ? (
          <div>
            <input placeholder="Nome da sua marca" value={brand} onChange={(e) => setBrand(e.target.value)} style={{ ...inputStyle, marginBottom: 8 }} />
            <textarea
              placeholder="Cores, estilo, frases, referências… (opcional)"
              value={notes} onChange={(e) => setNotes(e.target.value)} rows={3}
              style={{ ...inputStyle, marginBottom: 8, fontFamily: "inherit", resize: "vertical" }}
            />
            <label style={{ display: "inline-block", marginBottom: 10 }}>
              <input
                type="file" accept="image/*" style={{ display: "none" }}
                onChange={async (e) => { const f = e.target.files && e.target.files[0]; if (f) setLogo(await fileToCompressedDataURL(f, 800, 0.8)); }}
              />
              <span><Btn variant="ghost" style={{ padding: "6px 14px", fontSize: 12 }}>{logo ? "Trocar logo" : "📎 Enviar o logo da marca (opcional)"}</Btn></span>
            </label>
            {logo && <img src={logo} alt="Logo" style={{ display: "block", height: 48, marginBottom: 10, borderRadius: 6, border: "1px solid #E4E1D6" }} />}
            <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 6 }}>Sabores que terão a cinta:</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
              {available.map((p) => (
                <label key={p.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, border: "1px solid #D3D1C7", borderRadius: 8, padding: "6px 10px", cursor: "pointer" }}>
                  <input type="checkbox" checked={!!picked[p.id]} onChange={(e) => setPicked((s) => ({ ...s, [p.id]: e.target.checked }))} />
                  {p.flavor}
                </label>
              ))}
            </div>
            <div style={{ fontWeight: 700, marginBottom: 8 }}>
              Valor do desenvolvimento: {fmtBRL(totalFee)}
              {pickedFlavors.length > 1 && <span style={{ fontWeight: 400, fontSize: 12, color: "#8A7A63" }}> ({fees.map((f) => fmtBRL(f)).join(" + ")})</span>}
            </div>
          </div>
        ) : (
          <div>
            <select value={ownFlavor} onChange={(e) => setOwnFlavor(e.target.value)} style={{ ...inputStyle, marginBottom: 8 }}>
              <option value="">Sabor dessa arte</option>
              {available.map((p) => <option key={p.id} value={p.flavor}>{p.flavor}</option>)}
            </select>
            <label style={{ display: "inline-block", marginBottom: 8 }}>
              <input type="file" accept=".pdf,.cdr" style={{ display: "none" }} onChange={(e) => setOwnFile(e.target.files && e.target.files[0])} />
              <span><Btn variant="ghost" style={{ padding: "6px 14px", fontSize: 12 }}>{ownFile ? `📎 ${ownFile.name}` : "📎 Escolher arquivo PDF ou CDR"}</Btn></span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, marginBottom: 10 }}>
              <input type="checkbox" checked={sizeOk} onChange={(e) => setSizeOk(e.target.checked)} />
              Confirmo que o arquivo está na medida de {CINTA_SIZE_LABEL}
            </label>
            <div style={{ fontWeight: 700, marginBottom: 8 }}>Sem custo de criação — só {fmtBRL(bandFees.print)} por cinta impressa.</div>
          </div>
        )}

        {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 8 }}>{err}</div>}
        {msg && <div style={{ color: "#27500A", fontSize: 12, marginBottom: 8 }}>{msg}</div>}
        {available.length > 0 && (
          <Btn disabled={saving} onClick={mode === "criar" ? submitCreate : submitOwn}>
            {saving ? "Enviando…" : mode === "criar" ? "Solicitar criação da arte" : "Enviar arte para análise"}
          </Btn>
        )}
      </Card>

      <Card>
        <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 8 }}>Minhas artes</div>
        {myArts.length === 0 && <div style={{ fontSize: 13, color: "#8A7A63" }}>Você ainda não solicitou nenhuma arte.</div>}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {myArts.map((a) => (
            <div key={a.id}>
              <div style={{ fontWeight: 700, fontSize: 13 }}>Brownie {a.flavor}</div>
              <CintaArtInfo art={a} />
            </div>
          ))}
        </div>
        {myArts.some((a) => a.status === "pronta") && (
          <div style={{ fontSize: 12, color: "#27500A", marginTop: 10 }}>
            Sabores com arte pronta aparecem na loja com a opção "cinta personalizada" (+{fmtBRL(bandFees.print)} por unidade).
          </div>
        )}
      </Card>
    </div>
  );
}

// Staff side of the custom-band service: the designer (fabricante/adm)
// marks created arts ready, and approves or refuses reseller-supplied files.
function CintaStaffPanel({ arts }) {
  const isPending = (a) => a.status === "solicitada" || a.status === "em_analise";
  const sorted = [...arts].sort((a, b) => (isPending(b) ? 1 : 0) - (isPending(a) ? 1 : 0) || new Date(b.createdAt) - new Date(a.createdAt));

  async function update(art, patch) {
    try {
      await saveCintaArt({ ...art, ...patch });
    } catch (e) {
      console.error("cinta update error", e);
      alert("Não foi possível atualizar a arte. Tente novamente.");
    }
  }
  function refuse(art) {
    const note = window.prompt("Motivo da recusa (o revendedor vai ver):");
    if (note === null) return;
    update(art, { status: "recusada", designerNote: note.trim() });
  }
  function remove(art) {
    if (!confirm(`Excluir a arte de ${art.flavor} de ${art.email}? Os arquivos enviados também serão apagados.`)) return;
    deleteCintaArt(art);
  }

  if (sorted.length === 0) return <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhum pedido de cinta personalizada ainda.</div>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {sorted.map((a) => (
        <Card key={a.id}>
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 6 }}>
            <div>
              <div style={{ fontWeight: 700, color: "#3D2419" }}>{a.email}</div>
              <div style={{ fontSize: 12, color: "#8A7A63" }}>Brownie {a.flavor} · {new Date(a.createdAt).toLocaleString("pt-BR")}</div>
            </div>
            <CintaArtInfo art={a} />
          </div>
          {a.brand && <div style={{ fontSize: 13 }}><strong>Marca:</strong> {a.brand}</div>}
          {a.notes && <div style={{ fontSize: 13, whiteSpace: "pre-wrap" }}><strong>Briefing:</strong> {a.notes}</div>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            {a.logoFileId && <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => downloadCintaFile(a.logoFileId, "logo.jpg")}>Baixar logo</Btn>}
            {a.fileId && <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => downloadCintaFile(a.fileId, a.fileName)}>Baixar arte ({a.fileName})</Btn>}
            {a.status === "solicitada" && <Btn style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => update(a, { status: "pronta" })}>Marcar arte pronta</Btn>}
            {a.status === "em_analise" && (
              <>
                <Btn style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => update(a, { status: "pronta", designerNote: "" })}>Aprovar arte</Btn>
                <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => refuse(a)}>Recusar</Btn>
              </>
            )}
            {a.fee > 0 && !a.feePaid && <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => update(a, { feePaid: true })}>Marcar taxa paga</Btn>}
            <Btn variant="danger" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => remove(a)}>Excluir</Btn>
          </div>
        </Card>
      ))}
    </div>
  );
}

function Storefront({ email, role, products, orders, resellerInfo, cadastro, onSaveCadastro, onPlaceOrder, onRequestReseller, onConfirmDelivery, onSubmitSalesReport, chats, onSendChatMessage, cintaArts }) {
  const bandFees = useCintaFees();
  const myChat = chats.find((c) => c.email === email);
  const [cart, setCart] = useState({});
  const [addr, setAddr] = useState("");
  const [whats, setWhats] = useState("");
  const [paymentProof, setPaymentProof] = useState(null);
  const [uploadingProof, setUploadingProof] = useState(false);
  const [tab, setTab] = useState("loja");
  const [showCartModal, setShowCartModal] = useState(false);
  const [showInvestModal, setShowInvestModal] = useState(false);
  const [photoView, setPhotoView] = useState(null); // { src, name } for the full-size brownie photo
  useEffect(() => {
    if (!photoView) return;
    const onKey = (e) => { if (e.key === "Escape") setPhotoView(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [photoView]);
  const [pixQrImage, setPixQrImage] = useState(null);
  const [orderType, setOrderType] = useState("novo"); // "novo" | "reposicao" (revenda only)

  const activeProducts = products.filter((p) => p.active);
  const cartItems = Object.entries(cart).filter(([, q]) => q > 0);
  // Flavors whose custom-band art is ready: only those can be ordered with
  // the band (price + bandFees.print per unit, no development fee again).
  const readyFlavors = new Set((cintaArts || []).filter((a) => a.email === email && a.status === "pronta").map((a) => a.flavor));
  function lineInfo(key) {
    const { productId, custom } = parseLineKey(key);
    const product = products.find((pr) => pr.id === productId);
    return { productId, custom, product, unit: productPrice(product, role) + (custom ? bandFees.print : 0) };
  }
  const total = cartItems.reduce((s, [key, q]) => s + q * lineInfo(key).unit, 0);
  const totalUnits = cartItems.reduce((s, [, q]) => s + q, 0);

  useEffect(() => {
    if (role !== "cliente" || total <= 0) { setPixQrImage(null); return; }
    let cancelled = false;
    QRCode.toDataURL(buildPixCode(total), { width: 220, margin: 1 })
      .then((url) => { if (!cancelled) setPixQrImage(url); })
      .catch((e) => { console.error("pix qr error", e); if (!cancelled) setPixQrImage(null); });
    return () => { cancelled = true; };
  }, [role, total]);

  useEffect(() => {
    if (role !== "revenda" && tab === "cinta") setTab("loja");
  }, [role, tab]);
  useEffect(() => {
    if (role === "revenda") return;
    setCart((c) => {
      const entries = Object.entries(c);
      return entries.some(([k]) => k.endsWith("#c")) ? Object.fromEntries(entries.filter(([k]) => !k.endsWith("#c"))) : c;
    });
  }, [role]);

  // Abandoned-cart nudge: if items sit in the cart for a while with no
  // checkout, send one automated chat message offering help, plus a modal
  // + spoken alert to actually get the client's attention. Resets once
  // the cart empties (checkout or cleared), so a later cart can nudge again.
  const [cartNudged, setCartNudged] = useState(false);
  const [showNudgeModal, setShowNudgeModal] = useState(false);
  useEffect(() => {
    if (cartItems.length === 0) { setCartNudged(false); return; }
    if (cartNudged) return;
    const timer = setTimeout(() => {
      onSendChatMessage(email, "sistema", null, CART_NUDGE_MESSAGE);
      setShowNudgeModal(true);
      speakAlert("Ei! Precisa de ajuda com o seu pedido?");
      setCartNudged(true);
    }, CART_NUDGE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [cartItems.length, cartNudged, email, onSendChatMessage]);

  const myOrders = orders.filter((o) => o.email === email).sort((a, b) => new Date(b.date) - new Date(a.date));
  const pendingConsignment = myOrders.find((o) => o.role === "revenda" && o.paymentType === "consignado" && o.paymentStatus !== "pago");

  // Reseller minimums: a "novo pedido" always needs RESELLER_MIN_ORDER_UNITS
  // (so the very first purchase does too). A "reposição" may be as small as
  // what was sold in the previous order's sales report — but only possible
  // once that report exists — and can always be larger if they want.
  const lastRevendaOrder = myOrders.find((o) => o.role === "revenda");
  const lastSales = lastRevendaOrder && lastRevendaOrder.salesReport ? lastRevendaOrder.salesReport.items : [];
  const soldUnits = lastSales.reduce((s, it) => s + it.vendidos, 0);
  const canRestock = soldUnits > 0;
  const effectiveOrderType = role === "revenda" && canRestock ? orderType : "novo";
  const minUnits = effectiveOrderType === "reposicao" ? soldUnits : RESELLER_MIN_ORDER_UNITS;

  const canRequestReseller = role === "cliente" && (!resellerInfo || resellerInfo.status === "inativo");
  const pendingRequest = resellerInfo && resellerInfo.status === "pendente";

  function addQty(id, delta) {
    setCart((c) => ({ ...c, [id]: Math.max(0, (c[id] || 0) + delta) }));
  }

  async function handleProofUpload(file) {
    if (!file) return;
    setUploadingProof(true);
    try {
      setPaymentProof(await fileToCompressedDataURL(file));
    } finally {
      setUploadingProof(false);
    }
  }

  function copyPixKey() {
    const code = total > 0 ? buildPixCode(total) : PIX_CNPJ;
    navigator.clipboard?.writeText(code).then(
      () => alert(total > 0 ? "Código Pix copiado! Cole no app do seu banco (\"Pix Copia e Cola\")." : "Chave Pix copiada!"),
      () => {}
    );
  }

  function checkout() {
    if (cartItems.length === 0) return;
    if (!cadastro) { alert("Finalize seu cadastro (pessoa física ou jurídica) antes de fazer o pedido."); return; }
    if (!addr.trim() || !whats.trim()) { alert("Preencha endereço e WhatsApp para finalizar o pedido."); return; }
    const notReady = cartItems.map(([key]) => lineInfo(key)).find((l) => l.custom && !readyFlavors.has(l.product.flavor));
    if (notReady) { alert(`A arte da cinta personalizada de ${notReady.product.flavor} ainda não está pronta. Remova essa opção do carrinho ou aguarde a arte ficar pronta.`); return; }

    const baseOrder = {
      id: uid(),
      email,
      role,
      items: cartItems.map(([key, qty]) => {
        const { productId, custom, product, unit } = lineInfo(key);
        return { productId, lineKey: key, flavor: product.flavor, qty, unitPrice: unit, ...(custom ? { customBand: true } : {}) };
      }),
      total,
      address: addr,
      whatsapp: whats,
      status: STATUS_FLOW[0],
      date: new Date().toISOString(),
    };

    if (role === "revenda") {
      if (pendingConsignment) { alert("Você ainda tem uma consignação em aberto. Informe as vendas e aguarde a confirmação do pagamento antes de fazer um novo pedido."); return; }
      if (totalUnits < minUnits) {
        alert(effectiveOrderType === "reposicao"
          ? `Para repor o que foi vendido, o pedido precisa ter no mínimo ${soldUnits} unidades (você selecionou ${totalUnits}).`
          : `Um novo pedido de revenda precisa ter no mínimo ${RESELLER_MIN_ORDER_UNITS} unidades (você selecionou ${totalUnits}).`);
        return;
      }
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + RESELLER_PAYMENT_DAYS);
      onPlaceOrder({ ...baseOrder, orderType: effectiveOrderType, paymentType: "consignado", paymentStatus: "pendente", paymentDueDate: dueDate.toISOString() });
      setCart({}); setAddr(""); setWhats(""); setOrderType("novo");
      return;
    }

    if (!paymentProof) { alert("Envie o comprovante do pagamento via Pix para finalizar o pedido."); return; }
    onPlaceOrder({ ...baseOrder, paymentMethod: "Pix", paymentProof });
    setCart({}); setAddr(""); setWhats(""); setPaymentProof(null);
  }

  function cancelCart() {
    if (cartItems.length === 0) return false;
    if (!confirm("Cancelar esse pedido? Os itens do carrinho serão removidos.")) return false;
    setCart({});
    setAddr("");
    setWhats("");
    setPaymentProof(null);
    return true;
  }

  return (
    <div>
      <OrderStatusBanner orders={myOrders} onOpen={() => setTab("pedidos")} />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18, gap: 10 }}>
        <CartIcon count={cartItems.reduce((s, [, q]) => s + q, 0)} onClick={() => setShowCartModal(true)} />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
          <Btn variant={tab === "loja" ? "dark" : "ghost"} onClick={() => setTab("loja")}>Painel</Btn>
          <Btn variant={tab === "pedidos" ? "dark" : "ghost"} onClick={() => setTab("pedidos")}>Meus pedidos ({myOrders.length})</Btn>
          {role === "revenda" && <Btn variant={tab === "cinta" ? "dark" : "ghost"} onClick={() => setTab("cinta")}>Cinta personalizada</Btn>}
          <Btn variant={tab === "chat" ? "dark" : "ghost"} onClick={() => setTab("chat")}>Chat</Btn>
          <Btn variant="primary" onClick={() => setShowInvestModal(true)}>💚 Seja um investidor</Btn>
          <a
            href={SOCIAL_URL}
            target="_blank"
            rel="noopener noreferrer"
            style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 16px", borderRadius: 10, background: "#3D2419", color: "#fff", fontSize: 14, fontWeight: 600, textDecoration: "none" }}
          >
            📲 Siga-nos nas redes sociais
          </a>
        </div>
      </div>

      {!cadastro && <CadastroForm onSave={onSaveCadastro} />}

      {role === "cliente" && (
        <Card style={{ marginBottom: 18, background: "#FBEAF0" }}>
          {pendingRequest ? (
            <div style={{ fontSize: 13, color: "#72243E" }}>
              Sua solicitação de revenda está aguardando aprovação do adm.
            </div>
          ) : resellerInfo && resellerInfo.status === "ativo" ? (
            <div style={{ fontSize: 13, color: "#72243E" }}>
              Você já é revendedor(a) ativo(a) — troque de painel usando o seletor de acesso.
            </div>
          ) : (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
              <div style={{ fontSize: 13, color: "#72243E" }}>
                Descubra os benefícios de se tornar um revendedor.
              </div>
              {canRequestReseller && <Btn onClick={() => onRequestReseller(email)}>Torne-se um revendedor</Btn>}
            </div>
          )}
        </Card>
      )}

      {tab === "loja" && (
        <div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 14 }}>
            {activeProducts.map((p) => (
              <Card key={p.id}>
                {(p.photo || FLAVOR_IMAGES[p.flavor]) ? (
                  <div style={{ position: "relative", marginBottom: 10 }}>
                    <img
                      src={(p.photo || FLAVOR_IMAGES[p.flavor])}
                      alt={`Brownie ${p.flavor}`}
                      title="Clique para ver a foto inteira"
                      onClick={() => setPhotoView({ src: (p.photo || FLAVOR_IMAGES[p.flavor]), name: `Brownie ${p.flavor}` })}
                      style={{ display: "block", width: "100%", height: 90, borderRadius: 10, objectFit: "cover", cursor: "zoom-in" }}
                    />
                    <span style={{ position: "absolute", right: 6, bottom: 6, background: "rgba(61,36,25,.65)", color: "#fff", fontSize: 11, borderRadius: 999, padding: "2px 8px", pointerEvents: "none" }}>🔍 ampliar</span>
                  </div>
                ) : (
                  <div style={{ width: "100%", height: 90, borderRadius: 10, background: FLAVOR_COLORS[p.flavor] || "#D8C6A8", marginBottom: 10 }} />
                )}
                <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 2 }}>Brownie {p.flavor}</div>
                <div style={{ fontSize: 13, color: "#8A7A63", marginBottom: 10 }}>70g</div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 700, color: "#C4577A" }}>{fmtBRL(productPrice(p, role))}</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Btn variant="ghost" style={{ padding: "2px 10px" }} onClick={() => addQty(p.id, -1)}>-</Btn>
                    <span style={{ minWidth: 16, textAlign: "center" }}>{cart[p.id] || 0}</span>
                    <Btn variant="ghost" style={{ padding: "2px 10px" }} onClick={() => addQty(p.id, 1)}>+</Btn>
                  </div>
                </div>
                {role === "revenda" && readyFlavors.has(p.flavor) && (
                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px dashed #E4E1D6", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 12, color: "#5F5E5A" }}>
                      Com cinta personalizada<br />
                      <strong style={{ color: "#C4577A" }}>{fmtBRL(productPrice(p, role) + bandFees.print)}</strong> un.
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <Btn variant="ghost" style={{ padding: "2px 10px" }} onClick={() => addQty(p.id + "#c", -1)}>-</Btn>
                      <span style={{ minWidth: 16, textAlign: "center" }}>{cart[p.id + "#c"] || 0}</span>
                      <Btn variant="ghost" style={{ padding: "2px 10px" }} onClick={() => addQty(p.id + "#c", 1)}>+</Btn>
                    </div>
                  </div>
                )}
              </Card>
            ))}
          </div>

          <Card style={{ marginTop: 18 }}>
            <div style={{ fontWeight: 700, marginBottom: 10, color: "#3D2419" }}>Carrinho</div>
            {cartItems.length === 0 ? (
              <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhum item selecionado ainda.</div>
            ) : (
              <div>
                {cartItems.map(([key, q]) => {
                  const { product: p, custom, unit } = lineInfo(key);
                  return (
                    <div key={key} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 4 }}>
                      <span>{q}x Brownie {p.flavor}{custom ? " (cinta personalizada)" : ""}</span>
                      <span>{fmtBRL(q * unit)}</span>
                    </div>
                  );
                })}
                <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, marginTop: 8, borderTop: "1px solid #E4E1D6", paddingTop: 8 }}>
                  <span>Total</span>
                  <span>{fmtBRL(total)}</span>
                </div>
                {role === "revenda" && pendingConsignment ? (
                  <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: "#FBEAF0", color: "#72243E", fontSize: 13 }}>
                    Você tem uma consignação em aberto (vence em {new Date(pendingConsignment.paymentDueDate).toLocaleDateString("pt-BR")}).
                    Informe as vendas e aguarde a confirmação do pagamento em "Meus pedidos" antes de fazer um novo pedido.
                  </div>
                ) : (
                  <>
                    {role === "revenda" && (
                      <div style={{ marginTop: 12 }}>
                        <div style={{ fontSize: 12, fontWeight: 700, color: "#3D2419", marginBottom: 6 }}>Tipo do pedido</div>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
                          <Btn variant={effectiveOrderType === "novo" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => setOrderType("novo")}>
                            Novo pedido (mín. {RESELLER_MIN_ORDER_UNITS} un.)
                          </Btn>
                          <Btn
                            variant={effectiveOrderType === "reposicao" ? "dark" : "ghost"}
                            style={{ padding: "6px 14px", fontSize: 13 }}
                            disabled={!canRestock}
                            onClick={() => setOrderType("reposicao")}
                          >
                            Reposição{canRestock ? ` (mín. ${soldUnits} un.)` : ""}
                          </Btn>
                        </div>
                        <div style={{ fontSize: 12, color: "#8A7A63" }}>
                          {canRestock
                            ? <>Você informou {soldUnits} unidades vendidas no último pedido ({lastSales.filter((it) => it.vendidos > 0).map((it) => `${it.flavor}: ${it.vendidos}`).join(", ")}). Na reposição você pode pedir só o que vendeu ou mais.</>
                            : lastRevendaOrder
                              ? <>Para fazer uma reposição, informe as vendas do pedido anterior em "Meus pedidos".</>
                              : <>Na primeira compra o mínimo é de {RESELLER_MIN_ORDER_UNITS} unidades.</>}
                          {" "}({totalUnits} selecionadas) · Pagamento consignado, com {RESELLER_PAYMENT_DAYS} dias de prazo após a entrega.
                        </div>
                      </div>
                    )}
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 12 }}>
                      <input placeholder="Endereço de entrega" value={addr} onChange={(e) => setAddr(e.target.value)} style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }} />
                      <input placeholder="WhatsApp (00) 00000-0000" inputMode="tel" maxLength={15} value={whats} onChange={(e) => setWhats(maskPhone(e.target.value))} style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }} />
                    </div>
                    {role === "cliente" && (
                      <div style={{ marginTop: 12, padding: 10, borderRadius: 8, border: "1px solid #D3D1C7" }}>
                        <div style={{ fontWeight: 700, fontSize: 13, color: "#3D2419", marginBottom: 4 }}>Pagamento via Pix</div>
                        <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 6 }}>Chave Pix (CNPJ): <strong>{PIX_CNPJ}</strong></div>
                        {pixQrImage && (
                          <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
                            <img src={pixQrImage} alt="QR Code Pix" style={{ width: 160, height: 160, borderRadius: 8, border: "1px solid #E4E1D6" }} />
                          </div>
                        )}
                        <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={copyPixKey}>
                          {total > 0 ? "Copiar código Pix (copia e cola)" : "Copiar chave Pix"}
                        </Btn>
                        <div style={{ marginTop: 10 }}>
                          <label>
                            <input
                              type="file" accept="image/*" style={{ display: "none" }} disabled={uploadingProof}
                              onChange={(e) => handleProofUpload(e.target.files && e.target.files[0])}
                            />
                            <span>
                              <Btn variant="ghost" disabled={uploadingProof} style={{ padding: "6px 14px", fontSize: 12 }}>
                                {uploadingProof ? "Enviando…" : paymentProof ? "Trocar comprovante" : "📎 Enviar comprovante de pagamento"}
                              </Btn>
                            </span>
                          </label>
                          {paymentProof && (
                            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
                              <img src={paymentProof} alt="Comprovante" style={{ width: 40, height: 40, borderRadius: 6, objectFit: "cover" }} />
                              <span style={{ fontSize: 12, color: "#8A7A63" }}>Comprovante anexado</span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                      <Btn variant="ghost" style={{ flex: 1 }} onClick={cancelCart}>Cancelar pedido</Btn>
                      <Btn style={{ flex: 2 }} disabled={!cadastro} onClick={checkout}>
                        {cadastro ? "Finalizar pedido" : "Complete seu cadastro acima"}
                      </Btn>
                    </div>
                  </>
                )}
              </div>
            )}
          </Card>
        </div>
      )}

      {tab === "pedidos" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {myOrders.length === 0 && <div style={{ fontSize: 13, color: "#8A7A63" }}>Você ainda não fez pedidos.</div>}
          {myOrders.map((o) => (
            <Card key={o.id}>
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, flexWrap: "wrap", gap: 6 }}>
                <span style={{ fontSize: 12, color: "#8A7A63" }}>
                  {o.number != null && <b style={{ color: "#3D2419" }}>{fmtOrderNo(o)} · </b>}
                  {new Date(o.date).toLocaleString("pt-BR")}{" "}
                  {o.orderType && <Badge tone={o.orderType === "reposicao" ? "rose" : "gray"}>{o.orderType === "reposicao" ? "reposição" : "novo pedido"}</Badge>}
                </span>
                <span style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <StatusBadge status={o.status} />
                  <PaymentBadge order={o} />
                </span>
              </div>
              <div style={{ fontSize: 13 }}>
                {o.items.map((it, i) => <div key={i}>{it.qty}x Brownie {it.flavor}{it.customBand ? " · cinta personalizada" : ""}</div>)}
              </div>
              <div style={{ fontWeight: 700, marginTop: 6 }}>{fmtBRL(o.total)}</div>
              {(o.returnedUnits || 0) > 0 && (
                <div style={{ fontSize: 12, color: "#8A7A63", marginTop: 4 }}>
                  ↩ {o.returnedUnits} un. devolvida(s) · abatido {fmtBRL(o.returnedValue || 0)} do valor original {fmtBRL(o.originalTotal != null ? o.originalTotal : o.total)}
                </div>
              )}
              {o.paymentMethod === "Pix" && o.paymentProof && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
                  <img src={o.paymentProof} alt="Comprovante Pix" style={{ width: 36, height: 36, borderRadius: 6, objectFit: "cover" }} />
                  <span style={{ fontSize: 12, color: "#8A7A63" }}>Comprovante Pix enviado</span>
                </div>
              )}
              {o.paymentType === "consignado" && (
                <div style={{ marginTop: 6, fontSize: 12, color: "#8A7A63" }}>
                  Consignado · vence em {new Date(o.paymentDueDate).toLocaleDateString("pt-BR")} ·{" "}
                  <PayStatusBadge order={o} />
                  {paymentSummary(o).paid > 0 && !paymentSummary(o).legacyPaid && <> · recebido {fmtBRL(paymentSummary(o).paid)}</>}
                </div>
              )}
              {o.paymentType === "consignado" && !o.salesReport && (
                <SalesReportForm order={o} onSubmit={onSubmitSalesReport} />
              )}
              {o.salesReport && (
                <div style={{ marginTop: 10, borderTop: "1px solid #E4E1D6", paddingTop: 10, fontSize: 12, color: "#8A7A63" }}>
                  <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 4 }}>Vendas informadas</div>
                  {o.salesReport.items.map((it) => <div key={it.lineKey || it.productId}>{it.flavor}{it.customBand ? " (cinta personalizada)" : ""}: {it.vendidos} vendidos, {it.restantes} restantes</div>)}
                </div>
              )}
              <DeliveryConfirm order={o} onConfirmDelivery={onConfirmDelivery} />
            </Card>
          ))}
        </div>
      )}

      {tab === "cinta" && role === "revenda" && <CintaPanel email={email} products={products} arts={cintaArts || []} />}

      {tab === "chat" && (
        <Card>
          <div style={{ fontWeight: 700, marginBottom: 4, color: "#3D2419" }}>Fale com a gente</div>
          <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 10 }}>
            Tire suas dúvidas por aqui ou direto pelo WhatsApp:{" "}
            <a href={`https://wa.me/${WHATSAPP_NUMBER}`} target="_blank" rel="noreferrer" style={{ color: "#C4577A", fontWeight: 600 }}>(11) 96587-3079</a>
          </div>
          <ChatThread messages={myChat && myChat.messages} onSend={(text) => onSendChatMessage(email, "cliente", email, text)} />
        </Card>
      )}

      {photoView && (
        <div
          onClick={() => setPhotoView(null)}
          style={{ position: "fixed", inset: 0, background: "rgba(20,10,5,0.88)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", zIndex: 1100, padding: 16, cursor: "zoom-out" }}
        >
          <img
            src={photoView.src}
            alt={photoView.name}
            style={{ maxWidth: "100%", maxHeight: "82vh", objectFit: "contain", borderRadius: 12, boxShadow: "0 8px 40px rgba(0,0,0,.5)" }}
          />
          <div style={{ color: "#fff", marginTop: 12, fontFamily: "Georgia, serif", fontSize: 18 }}>{photoView.name}</div>
          <div style={{ color: "#D3C7B8", fontSize: 12, marginTop: 4 }}>Toque em qualquer lugar ou pressione Esc para fechar</div>
          <button
            onClick={() => setPhotoView(null)}
            aria-label="Fechar foto"
            style={{ position: "absolute", top: 14, right: 14, border: "none", background: "rgba(255,255,255,.18)", color: "#fff", fontSize: 22, width: 40, height: 40, borderRadius: 999, cursor: "pointer" }}
          >×</button>
        </div>
      )}

      {showCartModal && (
        <div
          onClick={() => setShowCartModal(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(61,36,25,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 380 }}>
            <Card>
              <div style={{ fontWeight: 700, fontSize: 16, color: "#3D2419", marginBottom: 10 }}>Seu carrinho</div>
              {cartItems.length === 0 ? (
                <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhum item selecionado ainda.</div>
              ) : (
                <div>
                  {cartItems.map(([key, q]) => {
                    const { product: p, custom, unit } = lineInfo(key);
                    return (
                      <div key={key} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 4 }}>
                        <span>{q}x Brownie {p.flavor}{custom ? " (cinta personalizada)" : ""}</span>
                        <span>{fmtBRL(q * unit)}</span>
                      </div>
                    );
                  })}
                  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, marginTop: 8, borderTop: "1px solid #E4E1D6", paddingTop: 8 }}>
                    <span>Total</span>
                    <span>{fmtBRL(total)}</span>
                  </div>
                </div>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
                <Btn variant="ghost" style={{ flex: 1 }} onClick={() => setShowCartModal(false)}>Fechar</Btn>
                {cartItems.length > 0 && (
                  <>
                    <Btn variant="danger" style={{ flex: 1 }} onClick={() => { if (cancelCart()) setShowCartModal(false); }}>Cancelar</Btn>
                    <Btn style={{ flex: 1 }} onClick={() => { setShowCartModal(false); setTab("loja"); }}>Finalizar</Btn>
                  </>
                )}
              </div>
            </Card>
          </div>
        </div>
      )}

      {showInvestModal && (
        <div
          onClick={() => setShowInvestModal(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(61,36,25,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 440, maxHeight: "92vh", overflowY: "auto" }}>
            <Card>
              <div style={{ fontSize: 32, textAlign: "center", marginBottom: 4 }}>💚</div>
              <div style={{ fontFamily: "Georgia, serif", fontWeight: 700, fontSize: 20, color: "#3D2419", textAlign: "center", marginBottom: 10 }}>
                Seja um investidor com propósito
              </div>
              <div style={{ fontSize: 14, color: "#5F5E5A", lineHeight: 1.55, marginBottom: 12 }}>
                Seu dinheiro pode fazer muito mais do que render. Investindo pela nossa parceria, você faz o seu capital trabalhar por você e, ao mesmo tempo, ajuda o projeto social da <strong>Associação EVVULD</strong> e as <strong>missões no Nordeste e em outros países</strong>.
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
                {[
                  ["📈", "Faça seu capital render", "Invista com uma plataforma pensada para unir resultado financeiro e propósito."],
                  ["🤝", "Transforme vidas", "Seu investimento apoia o projeto social da Associação EVVULD."],
                  ["🌍", "Leve esperança mais longe", "Contribua com missões no Nordeste e em outros países."],
                ].map(([icon, title, text]) => (
                  <div key={title} style={{ display: "flex", gap: 10, alignItems: "flex-start", background: "#FAF6EF", borderRadius: 10, padding: "8px 10px" }}>
                    <span style={{ fontSize: 20 }}>{icon}</span>
                    <div style={{ fontSize: 13, color: "#3D2419" }}><strong>{title}</strong><br /><span style={{ color: "#5F5E5A" }}>{text}</span></div>
                  </div>
                ))}
              </div>
              <div style={{ fontSize: 14, color: "#72243E", fontStyle: "italic", textAlign: "center", lineHeight: 1.5, marginBottom: 14 }}>
                Quem semeia com generosidade colhe frutos que vão além do que os olhos veem. Venha fazer parte dessa história!
              </div>
              <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
                <Btn variant="ghost" style={{ flex: 1 }} onClick={() => setShowInvestModal(false)}>Fechar</Btn>
                <a
                  href={INVEST_URL} target="_blank" rel="noopener noreferrer"
                  onClick={() => setShowInvestModal(false)}
                  style={{ flex: 2, textAlign: "center", textDecoration: "none", background: "#C4577A", color: "#fff", borderRadius: 8, padding: "10px 18px", fontSize: 14, fontWeight: 600 }}
                >
                  Comece a investir
                </a>
              </div>
              <div style={{ fontSize: 11, color: "#8A7A63", textAlign: "center", lineHeight: 1.4 }}>
                Você será direcionado ao site da Foccus Invest. Todo investimento envolve riscos e a rentabilidade não é garantida: avalie o seu perfil e leia as informações da plataforma antes de investir.
              </div>
            </Card>
          </div>
        </div>
      )}

      {showNudgeModal && (
        <div
          onClick={() => setShowNudgeModal(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(61,36,25,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 360 }}>
            <Card>
              <div style={{ fontSize: 32, textAlign: "center", marginBottom: 8 }}>🔔</div>
              <div style={{ fontWeight: 700, fontSize: 15, color: "#3D2419", marginBottom: 8, textAlign: "center" }}>Precisa de uma mãozinha?</div>
              <div style={{ fontSize: 13, color: "#5F5E5A", marginBottom: 14, textAlign: "center" }}>{CART_NUDGE_MESSAGE}</div>
              <div style={{ display: "flex", gap: 8 }}>
                <Btn variant="ghost" style={{ flex: 1 }} onClick={() => setShowNudgeModal(false)}>Fechar</Btn>
                <Btn style={{ flex: 1 }} onClick={() => { setShowNudgeModal(false); setTab("chat"); }}>Ir para o chat</Btn>
              </div>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}

// Lets fabricante/adm hand-register a client that pre-dates this system
// (e.g. someone who only ever ordered by WhatsApp), so their cadastro
// exists and old/offline orders can be logged against it.
function ManualClienteForm() {
  const inputStyle = { padding: 8, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box", width: "100%" };
  const [email, setEmail] = useState("");
  const [tipo, setTipo] = useState("fisica");
  const [nome, setNome] = useState("");
  const [documento, setDocumento] = useState("");
  const [endereco, setEndereco] = useState("");
  const [telefone, setTelefone] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const docLabel = tipo === "fisica" ? "CPF" : "CNPJ";
  const docLen = tipo === "fisica" ? 11 : 14;

  async function handleSave() {
    const em = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) { setErr("Digite um e-mail válido."); setMsg(""); return; }
    const docDigits = documento.replace(/\D/g, "");
    if (!nome.trim() || !endereco.trim() || !telefone.trim()) { setErr("Preencha todos os campos."); setMsg(""); return; }
    if (docDigits.length !== docLen) { setErr(`${docLabel} inválido — deve ter ${docLen} dígitos.`); setMsg(""); return; }
    setErr(""); setMsg(""); setSaving(true);
    try {
      await saveCliente(em, { tipo, nome: nome.trim(), documento: docDigits, endereco: endereco.trim(), telefone: telefone.trim() });
      setMsg(`Cliente ${em} cadastrado!`);
      setEmail(""); setNome(""); setDocumento(""); setEndereco(""); setTelefone("");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, marginBottom: 10, color: "#3D2419" }}>Criar cliente</div>
      <input placeholder="E-mail do cliente" value={email} onChange={(e) => setEmail(e.target.value)} style={{ ...inputStyle, marginBottom: 8 }} />
      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
        <Btn variant={tipo === "fisica" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => { setTipo("fisica"); setDocumento(""); }}>Pessoa física</Btn>
        <Btn variant={tipo === "juridica" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => { setTipo("juridica"); setDocumento(""); }}>Pessoa jurídica</Btn>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input placeholder={tipo === "fisica" ? "Nome completo" : "Razão social"} value={nome} onChange={(e) => setNome(e.target.value)} style={inputStyle} />
        <input placeholder={docLabel} value={documento} onChange={(e) => setDocumento(e.target.value)} style={inputStyle} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input placeholder="Endereço" value={endereco} onChange={(e) => setEndereco(e.target.value)} style={inputStyle} />
        <input placeholder="Telefone/WhatsApp (00) 00000-0000" inputMode="tel" maxLength={15} value={telefone} onChange={(e) => setTelefone(maskPhone(e.target.value))} style={inputStyle} />
      </div>
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 8 }}>{err}</div>}
      {msg && <div style={{ color: "#27500A", fontSize: 12, marginBottom: 8 }}>{msg}</div>}
      <Btn disabled={saving} onClick={handleSave}>{saving ? "Salvando…" : "Salvar cliente"}</Btn>
    </Card>
  );
}

// Staff-side order entry. mode "antigo" logs an order that already happened
// for a registered client's e-mail; mode "novo" ("Criar pedido") opens a
// live order for someone who isn't registered in the platform, identified
// by name + phone, so the day's orders stay under adm/fabricante control.
function ManualOrderForm({ products, clientInfos = [], orders = [], resellers = [], mode = "antigo", onDone }) {
  const novo = mode === "novo";
  const [cadastros, setCadastros] = useState([]);
  const [picked, setPicked] = useState(null);
  useEffect(() => {
    if (!novo) return;
    let alive = true;
    getDocs(clientesQueryRef())
      .then((snap) => { if (alive) setCadastros(snap.docs.map((d) => stripKind(d.data()))); })
      .catch((e) => console.error("clientes read error", e));
    return () => { alive = false; };
  }, [novo]);
  // Everyone already known: registered cadastros + anyone who ordered before
  // (including earlier walk-ins), merged by e-mail, newest data winning.
  const known = useMemo(() => {
    if (!novo) return [];
    const map = {};
    const get = (em) => (map[em] = map[em] || { email: em, name: "", whatsapp: "", address: "", role: "cliente", last: 0 });
    cadastros.forEach((c) => {
      if (!c.email) return;
      const k = get(c.email);
      k.name = c.nome || k.name;
      k.whatsapp = c.telefone || k.whatsapp;
      k.address = c.endereco || k.address;
    });
    orders.forEach((o) => {
      if (!o.email || o.isTest) return;
      const k = get(o.email);
      const t = new Date(o.date).getTime() || 0;
      if (t >= k.last) {
        k.last = t;
        k.role = o.role === "revenda" ? "revenda" : "cliente";
        if (!k.name || o.customerName) k.name = o.customerName || k.name;
        if (o.whatsapp && o.whatsapp !== "-") k.whatsapp = o.whatsapp;
        if (o.address && o.address !== "Retirada / não informado" && o.address !== "Pedido lançado manualmente") k.address = o.address;
      }
    });
    resellers.forEach((r) => { if (r.email && r.status === "ativo") get(r.email).role = "revenda"; });
    clientInfos.forEach((i) => {
      if (!map[i.email]) return;
      if (i.name) map[i.email].name = i.name;
      if (i.phone) map[i.email].whatsapp = i.phone;
      if (i.address) map[i.email].address = i.address;
    });
    const list = Object.values(map).filter((k) => k.name);
    const dup = {};
    list.forEach((k) => { const n = k.name.toLowerCase(); dup[n] = (dup[n] || 0) + 1; });
    list.forEach((k) => {
      k.label = dup[k.name.toLowerCase()] > 1 ? k.name + " · " + (k.whatsapp || k.email) : k.name;
    });
    return list.sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
  }, [novo, cadastros, orders, resellers, clientInfos]);

  function handleNameChange(v) {
    setName(v);
    const hit = known.find((k) => k.label.toLowerCase() === v.trim().toLowerCase());
    if (hit) {
      setName(hit.name);
      setPicked(hit.email);
      setRole(hit.role);
      setWhatsapp(maskPhone(hit.whatsapp));
      setEmail(isWalkInEmail(hit.email) ? "" : hit.email);
      setAddress(hit.address || "");
      setQtyByProduct({});
      if (hit.role !== "revenda" && paymentMethod === "Consignado (7 dias)") setPaymentMethod("");
    } else if (picked) {
      setPicked(null);
    }
  }
  function clearPicked() {
    setPicked(null); setName(""); setEmail(""); setWhatsapp(""); setAddress(""); setRole("cliente");
  }
  const inputStyle = { padding: 8, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box", width: "100%" };
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("cliente");
  const [date, setDate] = useState(() => toLocalInputValue(new Date()));
  const [status, setStatus] = useState(novo ? STATUS_FLOW[1] : "Pedido entregue");
  const [paymentMethod, setPaymentMethod] = useState("");
  const [address, setAddress] = useState("");
  const [whatsapp, setWhatsapp] = useState("");
  const [notes, setNotes] = useState("");
  const [qtyByProduct, setQtyByProduct] = useState({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const items = products.filter((p) => Number(qtyByProduct[p.id]) > 0).map((p) => ({
    productId: p.id, flavor: p.flavor, qty: Number(qtyByProduct[p.id]), unitPrice: productPrice(p, role),
  }));
  const total = items.reduce((s, it) => s + it.qty * it.unitPrice, 0);
  const consignado = paymentMethod === "Consignado (7 dias)";

  async function handleSave() {
    const emailTyped = email.trim().toLowerCase();
    const phoneDigits = whatsapp.replace(/\D/g, "");
    let em = emailTyped;
    if (novo) {
      if (!name.trim()) { setErr("Informe o nome do cliente."); setMsg(""); return; }
      if (phoneDigits.length < 8) { setErr("Informe o WhatsApp/telefone do cliente."); setMsg(""); return; }
      if (emailTyped && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTyped)) { setErr("E-mail inválido (ou deixe em branco)."); setMsg(""); return; }
      if (!emailTyped) em = phoneDigits + WALKIN_DOMAIN;
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) { setErr("Digite um e-mail válido."); setMsg(""); return; }
    if (items.length === 0) { setErr("Selecione ao menos um item (quantidade maior que zero)."); setMsg(""); return; }
    const when = new Date(date);
    if (isNaN(when.getTime())) { setErr("Data/hora inválida."); setMsg(""); return; }
    setErr(""); setMsg(""); setSaving(true);
    try {
      const order = {
        id: uid(),
        email: em,
        role,
        items,
        total,
        address: address.trim() || (novo ? "Retirada / não informado" : "Pedido lançado manualmente"),
        whatsapp: whatsapp.trim() || "-",
        status,
        date: when.toISOString(),
        manualEntry: true,
      };
      if (novo) {
        order.customerName = name.trim();
        if (!emailTyped) order.walkIn = true;
        if (notes.trim()) order.notes = notes.trim();
      }
      if (consignado) {
        const due = new Date(when);
        due.setDate(due.getDate() + RESELLER_PAYMENT_DAYS);
        order.paymentType = "consignado";
        order.paymentStatus = "pendente";
        order.paymentDueDate = due.toISOString();
      } else if (paymentMethod) {
        order.paymentMethod = paymentMethod;
      }
      if (novo) locallyCreatedOrderIds.add(order.id);
      const numbered = await assignOrderNumber(order);
      await saveOrder(numbered);
      const no = fmtOrderNo(numbered);
      setMsg((novo ? `Pedido de ${name.trim()} criado` : `Pedido de ${em} lançado`) + (no ? ` — ${no}` : "") + "!");
      setQtyByProduct({});
      if (novo) { setPicked(null); setName(""); setEmail(""); setWhatsapp(""); setAddress(""); setNotes(""); setPaymentMethod(""); setDate(toLocalInputValue(new Date())); if (onDone) onDone(); }
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, marginBottom: 10, color: "#3D2419" }}>{novo ? "Criar pedido (cliente/revendedor sem cadastro)" : "Lançar pedido antigo"}</div>
      {novo ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8, marginBottom: 8 }}>
            <div>
              <input
                list="manual-order-clients"
                placeholder="Nome do cliente * (digite ou escolha da lista)"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                style={inputStyle}
              />
              <datalist id="manual-order-clients">
                {known.map((k) => <option key={k.email} value={k.label}>{(isWalkInEmail(k.email) ? "" : k.email + " · ") + (k.whatsapp || "") + (k.role === "revenda" ? " · revenda" : "")}</option>)}
              </datalist>
              {picked ? (
                <div style={{ fontSize: 12, color: "#27500A", marginTop: 4 }}>
                  ✓ Cliente já cadastrado — dados carregados. <button type="button" onClick={clearPicked} style={{ background: "none", border: "none", color: "#8B4A5C", cursor: "pointer", textDecoration: "underline", fontSize: 12, padding: 0 }}>Trocar / novo cliente</button>
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "#8A7A63", marginTop: 4 }}>
                  {known.length > 0 ? `${known.length} cliente(s) na lista. Nome que não está na lista = novo cliente.` : "Novo cliente: preencha os dados abaixo."}
                </div>
              )}
            </div>
            <select value={role} onChange={(e) => { setRole(e.target.value); if (e.target.value !== "revenda" && consignado) setPaymentMethod(""); }} style={inputStyle}>
              <option value="cliente">Cliente final</option>
              <option value="revenda">Revenda</option>
            </select>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
            <input placeholder="WhatsApp/telefone * (00) 00000-0000" inputMode="tel" maxLength={15} value={whatsapp} onChange={(e) => setWhatsapp(maskPhone(e.target.value))} style={inputStyle} />
            <input placeholder="E-mail (opcional)" value={email} onChange={(e) => setEmail(e.target.value)} style={inputStyle} />
          </div>
        </>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8, marginBottom: 8 }}>
          <input placeholder="E-mail do cliente" value={email} onChange={(e) => setEmail(e.target.value)} style={inputStyle} />
          <select value={role} onChange={(e) => setRole(e.target.value)} style={inputStyle}>
            <option value="cliente">Cliente final</option>
            <option value="revenda">Revenda</option>
          </select>
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} style={inputStyle} />
        <select value={status} onChange={(e) => setStatus(e.target.value)} style={inputStyle}>
          {[...STATUS_FLOW, STATUS_CANCELLED].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: novo ? "1fr 1fr" : "1fr 1fr 1fr", gap: 8, marginBottom: 8 }}>
        <input placeholder={novo ? "Endereço de entrega (opcional)" : "Endereço (opcional)"} value={address} onChange={(e) => setAddress(e.target.value)} style={inputStyle} />
        {!novo && <input placeholder="WhatsApp (opcional)" inputMode="tel" maxLength={15} value={whatsapp} onChange={(e) => setWhatsapp(maskPhone(e.target.value))} style={inputStyle} />}
        <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)} style={inputStyle}>
          <option value="">Forma de pagamento</option>
          {PAYMENT_METHODS.map((pm) => <option key={pm} value={pm}>{pm}</option>)}
          {novo && role === "revenda" && <option value="Consignado (7 dias)">Consignado (7 dias)</option>}
        </select>
      </div>
      {novo && <input placeholder="Observações (opcional)" value={notes} onChange={(e) => setNotes(e.target.value)} style={{ ...inputStyle, marginBottom: 8 }} />}
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 6 }}>Itens ({role === "revenda" ? "preço revenda" : "preço cliente"}):</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: 8, marginBottom: 10 }}>
        {products.map((p) => (
          <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, border: "1px solid #D3D1C7", borderRadius: 8, padding: "6px 8px" }}>
            <span>{p.flavor}</span>
            <input
              type="number" min={0}
              value={qtyByProduct[p.id] || ""}
              onChange={(e) => setQtyByProduct((q) => ({ ...q, [p.id]: e.target.value }))}
              style={{ width: 48, padding: 4, borderRadius: 6, border: "1px solid #D3D1C7" }}
            />
          </div>
        ))}
      </div>
      <div style={{ fontWeight: 700, marginBottom: 8 }}>Total: {fmtBRL(total)}</div>
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginBottom: 8 }}>{err}</div>}
      {msg && <div style={{ color: "#27500A", fontSize: 12, marginBottom: 8 }}>{msg}</div>}
      <Btn disabled={saving} onClick={handleSave}>{saving ? "Salvando…" : novo ? "Criar pedido" : "Lançar pedido"}</Btn>
    </Card>
  );
}

function BellToggle({ role }) {
  const [enabled, setEnabled] = useState(() => isBellEnabled(role));
  const [settings, setSettingsState] = useState(() => getSoundSettings(role));
  const [open, setOpen] = useState(false);

  function toggle() {
    const next = !enabled;
    setBellEnabled(role, next);
    setEnabled(next);
    getAudioCtx();
    if (next) playConfirm(role);
  }
  function update(patch) {
    const next = { ...settings, ...patch };
    setSettingsState(next);
    setSoundSettings(role, next);
  }

  return (
    <>
      <Btn variant={enabled ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={toggle}>
        {enabled ? "🔔 Campainha ativada" : "🔕 Ativar campainha"}
      </Btn>
      <Btn variant="ghost" style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => { getAudioCtx(); setOpen(true); }}>
        ⚙ Som dos avisos
      </Btn>

      {open && (
        <div
          onClick={() => setOpen(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(61,36,25,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 420, maxHeight: "92vh", overflowY: "auto" }}>
            <Card>
              <div style={{ fontWeight: 700, fontSize: 16, color: "#3D2419", marginBottom: 6 }}>Som dos avisos</div>
              <div style={{ fontSize: 13, color: "#5F5E5A", marginBottom: 12 }}>
                Você é avisado quando chega um pedido novo e quando alguém chama no chat. Escolha como quer ouvir:
              </div>
              <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
                <Btn variant={settings.mode === "voz" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => update({ mode: "voz" })}>🗣 Alguém falando</Btn>
                <Btn variant={settings.mode === "sino" ? "dark" : "ghost"} style={{ padding: "6px 14px", fontSize: 13 }} onClick={() => update({ mode: "sino" })}>🔔 Campainha</Btn>
              </div>

              {settings.mode === "sino" ? (
                <div>
                  <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 6 }}>Escolha o sino:</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 8 }}>
                    {BELL_SOUNDS.map((b) => (
                      <div
                        key={b.id}
                        style={{
                          display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 10px", borderRadius: 8,
                          border: "1px solid " + (settings.bell === b.id ? "#C4577A" : "#E4E1D6"), background: settings.bell === b.id ? "#FBEAF0" : "#fff",
                        }}
                      >
                        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer", flex: 1 }}>
                          <input type="radio" name={"bell-" + role} checked={settings.bell === b.id} onChange={() => update({ bell: b.id })} />
                          {b.name}
                        </label>
                        <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => playBell(b.id, 1)}>▶ Ouvir</Btn>
                      </div>
                    ))}
                  </div>
                  <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 12 }}>Pedido novo: o sino toca 3 vezes · Mensagem no chat: toca 1 vez.</div>
                </div>
              ) : (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <div style={{ fontSize: 12, color: "#5F5E5A" }}><strong>Pedido novo:</strong> “{alertMessage("order")}”</div>
                    <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => speakAlert(alertMessage("order"))}>▶ Ouvir</Btn>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <div style={{ fontSize: 12, color: "#5F5E5A" }}><strong>Chat:</strong> “{alertMessage("chat")}”</div>
                    <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => speakAlert(alertMessage("chat"))}>▶ Ouvir</Btn>
                  </div>
                </div>
              )}

              <div style={{ fontSize: 11, color: "#8A7A63", marginBottom: 12 }}>
                Os avisos só tocam com a campainha ativada. Se acabou de abrir a página, clique em qualquer lugar uma vez para o navegador liberar o som.
              </div>
              <Btn style={{ width: "100%" }} onClick={() => setOpen(false)}>Pronto</Btn>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}

// ---------- Fabricante ----------
// Full order card shared by the Fabricante and Adm "Pedidos" tabs, so both
// panels show the same details and controls.
// Open/closed state per order id for the Pedidos lists (all start collapsed).
function useOpenIds() {
  const [map, setMap] = useState({});
  return {
    isOpen: (id) => !!map[id],
    toggle: (id) => setMap((m) => ({ ...m, [id]: !m[id] })),
    expandAll: (ids) => setMap(Object.fromEntries(ids.map((id) => [id, true]))),
    collapseAll: () => setMap({}),
  };
}

function OrderCard({ o, products = [], open, onToggle, onUpdateStatus, onDeleteOrder, onMarkPaymentReceived }) {
  if (!open) {
    // collapsed: one compact summary row
    return (
      <Card style={{ padding: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <div onClick={onToggle} role="button" tabIndex={0} aria-expanded="false" onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); } }} style={{ display: "flex", gap: 10, alignItems: "center", cursor: "pointer", minWidth: 0 }}>
            <span style={{ fontSize: 14, color: "#8A7A63" }} title="Expandir detalhes">▸</span>
            <div>
              <div style={{ fontWeight: 700, color: "#3D2419" }}>{o.number != null && <span style={{ color: "#8B4A5C" }}>{fmtOrderNo(o)} · </span>}{orderWho(o)} <Badge tone={o.role === "revenda" ? "rose" : "gray"}>{o.role}</Badge>{o.walkIn && <Badge tone="gold">sem cadastro</Badge>}{o.orderType && <Badge tone={o.orderType === "reposicao" ? "rose" : "gray"}>{o.orderType === "reposicao" ? "reposição" : "novo pedido"}</Badge>}{o.isTest && <Badge tone="gold">🔔 teste</Badge>}</div>
              <div style={{ fontSize: 12, color: "#8A7A63" }}>{new Date(o.date).toLocaleString("pt-BR")} · {fmtBRL(o.total)}{(o.returnedUnits || 0) > 0 ? " · ↩ " + o.returnedUnits + " devolvido(s)" : ""}</div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <StatusBadge status={o.status} />
            <PaymentBadge order={o} editable />
            {o.paymentType === "consignado" && <PayStatusBadge order={o} />}
            {o.paymentType === "consignado" && paymentSummary(o).balance > 0.005 && (
              <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={onToggle}>Dar baixa</Btn>
            )}
            <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={onToggle}>Ver detalhes</Btn>
            <Btn variant="danger" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onDeleteOrder(o.id)}>Excluir</Btn>
          </div>
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
        <div style={{ display: "flex", gap: 10 }}>
          <button onClick={onToggle} aria-expanded="true" title="Recolher" style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 14, color: "#8A7A63", padding: "0 2px", alignSelf: "flex-start" }}>▾</button>
              <Avatar email={o.customerName || o.email} size={32} />
          <div>
            <div style={{ fontWeight: 700, color: "#3D2419" }}>{o.number != null && <span style={{ color: "#8B4A5C" }}>{fmtOrderNo(o)} · </span>}{orderWho(o)} <Badge tone={o.role === "revenda" ? "rose" : "gray"}>{o.role}</Badge>{o.walkIn && <Badge tone="gold">sem cadastro</Badge>}{o.orderType && <Badge tone={o.orderType === "reposicao" ? "rose" : "gray"}>{o.orderType === "reposicao" ? "reposição" : "novo pedido"}</Badge>}{o.isTest && <Badge tone="gold">🔔 teste</Badge>}</div>
            <div style={{ fontSize: 12, color: "#8A7A63" }}>{new Date(o.date).toLocaleString("pt-BR")} · {o.address} · {o.whatsapp}</div>
            {o.notes && <div style={{ fontSize: 12, color: "#8A7A63" }}>Obs.: {o.notes}</div>}
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
          <StatusBadge status={o.status} />
          <PaymentBadge order={o} editable />
          <Btn variant="ghost" style={{ padding: "3px 10px", fontSize: 12 }} onClick={onToggle}>▴ Ocultar detalhes</Btn>
        </div>
      </div>
      <div style={{ fontSize: 13, marginBottom: 8 }}>
        {o.items.map((it, i) => (
          <div key={i}>
            {it.qty}x Brownie {it.flavor} — {fmtBRL(it.unitPrice)}
            {it.returned > 0 && <span style={{ color: "#C4577A" }}> · ↩ {it.returned} devolvido(s)</span>}
            {it.customBand && <> <Badge tone="rose">cinta personalizada</Badge></>}
          </div>
        ))}
      </div>
      <div style={{ fontWeight: 700, marginBottom: 8 }}>{fmtBRL(o.total)}</div>
      <ReturnsControl order={o} />
      {!o.isTest && <DateControl order={o} />}
      {!o.isTest && o.status !== STATUS_CANCELLED && <ItemsControl order={o} products={products} />}
      {!o.isTest && o.status !== STATUS_CANCELLED && <DeliveryControl order={o} />}
      {o.deliveryPhoto && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <img src={o.deliveryPhoto} alt="Foto da entrega" style={{ width: 56, height: 56, borderRadius: 8, objectFit: "cover" }} />
          <span style={{ fontSize: 12, color: "#8A7A63" }}>Foto de confirmação enviada pelo cliente</span>
        </div>
      )}
      {o.paymentMethod === "Pix" && o.paymentProof && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <img src={o.paymentProof} alt="Comprovante Pix" style={{ width: 56, height: 56, borderRadius: 8, objectFit: "cover" }} />
          <span style={{ fontSize: 12, color: "#8A7A63" }}>Comprovante Pix do cliente</span>
        </div>
      )}
      {o.paymentType === "consignado" && <PaymentsControl order={o} onReceiveAll={onMarkPaymentReceived} />}
      {o.salesReport && (
        <div style={{ marginBottom: 8, fontSize: 12, color: "#8A7A63" }}>
          <div style={{ fontWeight: 700, color: "#3D2419" }}>Vendas informadas pelo revendedor</div>
          {o.salesReport.items.map((it) => <div key={it.lineKey || it.productId}>{it.flavor}{it.customBand ? " (cinta personalizada)" : ""}: {it.vendidos} vendidos, {it.restantes} restantes</div>)}
        </div>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <select
          value={o.status}
          onChange={(e) => onUpdateStatus(o.id, e.target.value)}
          style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }}
        >
          {[...STATUS_FLOW, STATUS_CANCELLED].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <Btn variant="danger" style={{ padding: "8px 14px", fontSize: 13 }} onClick={() => onDeleteOrder(o.id)}>Excluir</Btn>
        <Btn variant="ghost" style={{ padding: "8px 14px", fontSize: 13 }} onClick={onToggle}>▴ Ocultar detalhes</Btn>
      </div>
    </Card>
  );
}

function Fabricante({ clientInfos = [], orders: ordersRaw, products, stock, resellers, chats, cintaArts, currentEmail, onUpdateStatus, onApproveReseller, onRejectReseller, onToggleProduct, onDeleteOrder, onManualResellerToggle, onMarkPaymentReceived, onCreateTestOrder, onSendChatMessage }) {
  const orders = useMemo(() => applyClientInfos(ordersRaw, clientInfos), [ordersRaw, clientInfos]);
  const [tab, setTab] = useState("pedidos");
  const [showCreate, setShowCreate] = useState(false);
  const openIds = useOpenIds();
  const sorted = [...orders].sort((a, b) => new Date(b.date) - new Date(a.date));
  const lowStock = stock.filter((s) => s.qty <= s.min);
  const pendingCintas = (cintaArts || []).filter((a) => a.status === "solicitada" || a.status === "em_analise").length;
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Btn variant={tab === "pedidos" ? "dark" : "ghost"} onClick={() => setTab("pedidos")}>Pedidos</Btn>
          <Btn variant={tab === "estoque" ? "dark" : "ghost"} onClick={() => setTab("estoque")}>
            Estoque{lowStock.length > 0 && ` (${lowStock.length} em falta)`}
          </Btn>
          <Btn variant={tab === "entregadores" ? "dark" : "ghost"} onClick={() => setTab("entregadores")}>🛵 Entregadores</Btn>
          <Btn variant={tab === "administracao" ? "dark" : "ghost"} onClick={() => setTab("administracao")}>Administração{pendingCintas > 0 && ` (${pendingCintas} cinta${pendingCintas > 1 ? "s" : ""} pendente${pendingCintas > 1 ? "s" : ""})`}</Btn>
          <Btn variant={tab === "chat" ? "dark" : "ghost"} onClick={() => setTab("chat")}>Chat</Btn>
          <BellToggle role="fabricante" />
        </div>
        {tab === "pedidos" && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Btn variant={showCreate ? "dark" : "primary"} onClick={() => setShowCreate((v) => !v)}>{showCreate ? "Fechar" : "+ Criar pedido"}</Btn>
            <Btn variant="ghost" onClick={() => openIds.expandAll(sorted.map((x) => x.id))}>Expandir todos</Btn>
            <Btn variant="ghost" onClick={openIds.collapseAll}>Recolher todos</Btn>
            <Btn variant="ghost" onClick={() => downloadCSV("pedidos.csv", [
              ["Nº", "Data", "Cliente", "Perfil", "Itens", "Total", "Endereço", "WhatsApp", "Status", "Pagamento"],
              ...sorted.map((o) => [o.number != null ? o.number : "", new Date(o.date).toLocaleString("pt-BR"), orderWho(o), o.role, o.items.map(itemLabel).join("; "), o.total.toFixed(2), o.address, o.whatsapp, o.status, paymentLabel(o)]),
            ])}>Exportar XLSX/CSV</Btn>
            <Btn variant="ghost" onClick={() => printReport("Relatório de pedidos", [
              ["Nº", "Data", "Cliente", "Itens", "Total", "Status", "Pagamento"],
              ...sorted.map((o) => [o.number != null ? o.number : "", new Date(o.date).toLocaleString("pt-BR"), orderWho(o), o.items.map(itemLabel).join("; "), fmtBRL(o.total), o.status, paymentLabel(o)]),
            ])}>Imprimir PDF</Btn>
          </div>
        )}
      </div>

      {tab === "estoque" && (
        <Card>
          <div style={{ fontWeight: 700, marginBottom: 10, color: "#3D2419" }}>Ingredientes disponíveis</div>
          <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 12 }}>
            Visualização apenas para consulta — ajustes de quantidade são feitos no controle de estoque.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {stock.map((s) => (
              <div key={s.id} style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8, alignItems: "center", fontSize: 13 }}>
                <span style={{ color: s.qty <= s.min ? "#C4394A" : "#2C2C2A" }}>{s.name}{s.qty <= s.min && " ⚠ em falta"}</span>
                <span style={{ color: "#8A7A63", textAlign: "right" }}>{s.qty} {s.unit} <span style={{ color: "#B4B2A9" }}>(mín {s.min})</span></span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {tab === "entregadores" && <CouriersEditor />}

      {tab === "administracao" && (
        <Adm
          clientInfos={clientInfos}
          orders={ordersRaw}
          products={products}
          stock={stock}
          resellers={resellers}
          onApproveReseller={onApproveReseller}
          onRejectReseller={onRejectReseller}
          onToggleProduct={onToggleProduct}
          onDeleteOrder={onDeleteOrder}
          onUpdateStatus={onUpdateStatus}
          onManualResellerToggle={onManualResellerToggle}
          onMarkPaymentReceived={onMarkPaymentReceived}
          onCreateTestOrder={onCreateTestOrder}
          cintaArts={cintaArts}
          bellRole="fabricante"
        />
      )}

      {tab === "chat" && (
        <ChatPanel chats={chats} orders={orders} onSend={(clientEmail, text) => onSendChatMessage(clientEmail, "fabricante", currentEmail, text)} />
      )}

      {tab === "pedidos" && showCreate && <ManualOrderForm products={products} clientInfos={clientInfos} orders={orders} resellers={resellers} mode="novo" onDone={() => setShowCreate(false)} />}

      {tab === "pedidos" && (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {sorted.length === 0 && <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhum pedido ainda.</div>}
        {sorted.map((o) => (
          <OrderCard key={o.id} o={o} products={products} open={openIds.isOpen(o.id)} onToggle={() => openIds.toggle(o.id)} onUpdateStatus={onUpdateStatus} onDeleteOrder={onDeleteOrder} onMarkPaymentReceived={onMarkPaymentReceived} />
        ))}
      </div>
      )}
    </div>
  );
}

// ---------- Estoque ----------
function Estoque({ stock, products, onUpdateStock, onAddIngredient, onRemoveIngredient, onToggleProduct }) {
  const [newIng, setNewIng] = useState({ name: "", qty: "", unit: "kg", min: "" });
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginBottom: 14 }}>
        <Btn variant="ghost" onClick={() => downloadCSV("estoque.csv", [
          ["Ingrediente", "Quantidade", "Unidade", "Mínimo"],
          ...stock.map((s) => [s.name, s.qty, s.unit, s.min]),
        ])}>Exportar XLSX/CSV</Btn>
        <Btn variant="ghost" onClick={() => printReport("Relatório de estoque", [
          ["Ingrediente", "Quantidade", "Unidade", "Mínimo"],
          ...stock.map((s) => [s.name, s.qty, s.unit, s.min]),
        ])}>Imprimir PDF</Btn>
      </div>

      <Card style={{ marginBottom: 18 }}>
        <div style={{ fontWeight: 700, marginBottom: 10, color: "#3D2419" }}>Ingredientes</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {stock.map((s) => (
            <div key={s.id} style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr auto", gap: 8, alignItems: "center", fontSize: 13 }}>
              <span style={{ color: s.qty <= s.min ? "#C4394A" : "#2C2C2A" }}>{s.name}{s.qty <= s.min && " ⚠"}</span>
              <input type="number" value={s.qty} onChange={(e) => onUpdateStock(s.id, { qty: Number(e.target.value) })} style={{ padding: 6, borderRadius: 6, border: "1px solid #D3D1C7" }} />
              <span style={{ color: "#8A7A63" }}>{s.unit} · mín {s.min}</span>
              <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onRemoveIngredient(s.id)}>Remover</Btn>
            </div>
          ))}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr auto", gap: 8, marginTop: 14 }}>
          <input placeholder="Novo ingrediente" value={newIng.name} onChange={(e) => setNewIng({ ...newIng, name: e.target.value })} style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }} />
          <input placeholder="Qtd" type="number" value={newIng.qty} onChange={(e) => setNewIng({ ...newIng, qty: e.target.value })} style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }} />
          <input placeholder="Unidade" value={newIng.unit} onChange={(e) => setNewIng({ ...newIng, unit: e.target.value })} style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }} />
          <input placeholder="Mínimo" type="number" value={newIng.min} onChange={(e) => setNewIng({ ...newIng, min: e.target.value })} style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7" }} />
          <Btn onClick={() => {
            if (!newIng.name.trim()) return;
            onAddIngredient({ id: uid(), name: newIng.name, qty: Number(newIng.qty) || 0, unit: newIng.unit || "un", min: Number(newIng.min) || 0 });
            setNewIng({ name: "", qty: "", unit: "kg", min: "" });
          }}>Adicionar</Btn>
        </div>
      </Card>

      <Card>
        <div style={{ fontWeight: 700, marginBottom: 10, color: "#3D2419" }}>Produtos (sabores de brownie)</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {products.map((p) => (
            <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13 }}>
              <span>Brownie {p.flavor}</span>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Badge tone={p.active ? "green" : "gray"}>{p.active ? "ativo" : "inativo"}</Badge>
                <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onToggleProduct(p.id)}>{p.active ? "Desativar" : "Ativar"}</Btn>
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

// ---------- Adm ----------
// Editable custom-band ("cinta") fees, shown in the Produtos tab.
function CintaFeesEditor() {
  const bandFees = useCintaFees();
  const fmt = (n) => n.toFixed(2).replace(".", ",");
  const [vals, setVals] = useState({ print: fmt(bandFees.print), first: fmt(bandFees.first), extra: fmt(bandFees.extra) });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => { setVals({ print: fmt(bandFees.print), first: fmt(bandFees.first), extra: fmt(bandFees.extra) }); }, [bandFees.print, bandFees.first, bandFees.extra]);

  const n = { print: parsePriceInput(vals.print), first: parsePriceInput(vals.first), extra: parsePriceInput(vals.extra) };
  const changed = n.print !== bandFees.print || n.first !== bandFees.first || n.extra !== bandFees.extra;
  const inputStyle = { width: 90, padding: 6, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box" };
  const field = (key, label) => (
    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "#5F5E5A" }}>
      {label}
      <input value={vals[key]} onChange={(e) => setVals((v) => ({ ...v, [key]: e.target.value }))} inputMode="decimal" style={inputStyle} aria-label={label} />
    </label>
  );

  async function handleSave() {
    if ([n.print, n.first, n.extra].some((x) => !(x >= 0 && x <= 9999)) || !(n.print > 0)) { setErr("Informe valores válidos (a taxa de impressão precisa ser maior que zero)."); setMsg(""); return; }
    setErr(""); setSaving(true);
    try {
      await saveSettingsPatch({ cintaPrintUnit: n.print, cintaArtFirstFee: n.first, cintaArtExtraFee: n.extra });
      setMsg("Taxas salvas!");
      setTimeout(() => setMsg(""), 3000);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 4 }}>Taxas da cinta personalizada (revenda)</div>
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 10 }}>
        A taxa de impressão é somada ao preço de cada brownie com cinta. As taxas de criação valem para as próximas artes solicitadas.
      </div>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        {field("print", "Impressão por cinta (R$)")}
        {field("first", "Criação da arte — 1º sabor (R$)")}
        {field("extra", "Mesma arte, outro sabor (R$)")}
        <Btn disabled={!changed || saving} style={{ padding: "6px 14px", fontSize: 12 }} onClick={handleSave}>{saving ? "Salvando…" : "Salvar taxas"}</Btn>
        {msg && <span style={{ fontSize: 12, color: "#27500A" }}>{msg}</span>}
        {err && <span style={{ fontSize: 12, color: "#C4394A" }}>{err}</span>}
      </div>
    </Card>
  );
}

// Delivery people (name + WhatsApp), kept in the shared settings so every
// staff device sees the same list; used by "Enviar ao entregador".
function CouriersEditor() {
  const couriers = useCouriers();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const inputStyle = { padding: 6, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box" };
  async function add() {
    if (!name.trim()) { setErr("Informe o nome do entregador."); return; }
    if (phone.replace(/[^0-9]/g, "").length < 10) { setErr("Informe o WhatsApp com DDD."); return; }
    setErr(""); setSaving(true);
    try {
      await saveSettingsPatch({ couriers: [...couriers, { id: uid(), name: name.trim(), phone }] });
      setName(""); setPhone("");
    } finally {
      setSaving(false);
    }
  }
  async function remove(id) {
    if (!window.confirm("Remover este entregador?")) return;
    await saveSettingsPatch({ couriers: couriers.filter((c) => c.id !== id) });
  }
  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 4 }}>Entregadores</div>
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 10 }}>
        Usados no botão “🛵 Enviar ao entregador” dos pedidos. Os números ficam só dentro do sistema.
      </div>
      {couriers.length === 0 && <div style={{ fontSize: 13, color: "#8A7A63", marginBottom: 8 }}>Nenhum entregador cadastrado.</div>}
      {couriers.map((c, i) => (
        <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13, marginBottom: 6, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700 }}>{courierLabel(c, i)}</span>
          <span style={{ color: "#5F5E5A" }}>{c.phone}</span>
          <Btn variant="ghost" style={{ padding: "2px 10px", fontSize: 12 }} onClick={() => remove(c.id)}>Remover</Btn>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
        <input placeholder="Nome do entregador" value={name} onChange={(e) => setName(e.target.value)} style={{ ...inputStyle, minWidth: 180 }} />
        <input placeholder="(00) 00000-0000" inputMode="tel" maxLength={15} value={phone} onChange={(e) => setPhone(maskPhone(e.target.value))} style={{ ...inputStyle, width: 150 }} />
        <Btn disabled={saving} style={{ padding: "6px 14px", fontSize: 13 }} onClick={add}>{saving ? "Salvando…" : "Adicionar"}</Btn>
      </div>
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginTop: 6 }}>{err}</div>}
    </Card>
  );
}

// Adds a new flavor/product to the store (name, both prices, optional photo).
function ProductAdder({ products }) {
  const [flavor, setFlavor] = useState("");
  const [cli, setCli] = useState("");
  const [rev, setRev] = useState("");
  const [photo, setPhoto] = useState(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const inputStyle = { padding: 6, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box" };

  async function pickPhoto(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const data = await fileToCompressedDataURL(file, 480, 0.6);
      if (data.length > 150000) { setErr("Foto muito grande. Use uma imagem menor."); return; }
      setErr(""); setPhoto(data);
    } catch (e2) {
      setErr("Não foi possível ler a imagem.");
    }
  }
  async function add() {
    const name = flavor.trim();
    const nCli = parsePriceInput(cli);
    const nRev = parsePriceInput(rev);
    if (!name) { setErr("Informe o nome do sabor."); setMsg(""); return; }
    if (products.some((p) => p.flavor.trim().toLowerCase() === name.toLowerCase())) { setErr("Já existe um produto com esse nome."); setMsg(""); return; }
    if (!(nCli > 0 && nCli <= 9999) || !(nRev > 0 && nRev <= 9999)) { setErr("Informe os preços (maiores que zero, ex.: 14,00)."); setMsg(""); return; }
    setErr(""); setSaving(true);
    try {
      const p = { id: "p" + uid(), flavor: name, active: true, priceCliente: nCli, priceRevenda: nRev };
      if (photo) p.photo = photo;
      await save("metanoia_products", [...products, p]);
      setFlavor(""); setCli(""); setRev(""); setPhoto(null);
      setMsg("Produto “" + name + "” adicionado!");
      setTimeout(() => setMsg(""), 3000);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Card style={{ marginBottom: 14 }}>
      <div style={{ fontWeight: 700, color: "#3D2419", marginBottom: 4 }}>Adicionar produto</div>
      <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 10 }}>O novo sabor já aparece na loja, nos pedidos manuais e nos pedidos de cinta personalizada.</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "#5F5E5A" }}>
          Nome do sabor
          <input placeholder="Ex.: Pistache" value={flavor} onChange={(e) => setFlavor(e.target.value)} style={{ ...inputStyle, width: 180 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "#5F5E5A" }}>
          Preço cliente (R$)
          <input value={cli} onChange={(e) => setCli(e.target.value)} inputMode="decimal" style={{ ...inputStyle, width: 100 }} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "#5F5E5A" }}>
          Preço revenda (R$)
          <input value={rev} onChange={(e) => setRev(e.target.value)} inputMode="decimal" style={{ ...inputStyle, width: 100 }} />
        </label>
        <label style={{ border: "1px solid #D3D1C7", borderRadius: 8, padding: "6px 10px", fontSize: 12, cursor: "pointer", background: "#fff", display: "flex", alignItems: "center", gap: 6 }}>
          {photo ? <img src={photo} alt="" style={{ width: 24, height: 24, borderRadius: 4, objectFit: "cover" }} /> : "📷"} {photo ? "Foto escolhida" : "Foto (opcional)"}
          <input type="file" accept="image/*" onChange={pickPhoto} style={{ display: "none" }} />
        </label>
        <Btn disabled={saving} style={{ padding: "6px 14px", fontSize: 13 }} onClick={add}>{saving ? "Salvando…" : "Adicionar produto"}</Btn>
      </div>
      {err && <div style={{ color: "#C4394A", fontSize: 12, marginTop: 6 }}>{err}</div>}
      {msg && <div style={{ color: "#27500A", fontSize: 12, marginTop: 6 }}>{msg}</div>}
    </Card>
  );
}

// One row of the Produtos tab: on/off switch plus editable prices.
function ProductRow({ p, products, onToggleProduct }) {
  const [photoErr, setPhotoErr] = useState("");
  const curCli = productPrice(p, "cliente");
  const curRev = productPrice(p, "revenda");
  const [cli, setCli] = useState(curCli.toFixed(2).replace(".", ","));
  const [rev, setRev] = useState(curRev.toFixed(2).replace(".", ","));
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  // follow changes made from another device/panel
  useEffect(() => { setCli(curCli.toFixed(2).replace(".", ",")); }, [curCli]);
  useEffect(() => { setRev(curRev.toFixed(2).replace(".", ",")); }, [curRev]);

  const nCli = parsePriceInput(cli);
  const nRev = parsePriceInput(rev);
  const changed = nCli !== curCli || nRev !== curRev;
  const inputStyle = { width: 78, padding: 6, borderRadius: 8, border: "1px solid #D3D1C7", boxSizing: "border-box" };

  async function handleSave() {
    if (!(nCli > 0 && nCli <= 9999) || !(nRev > 0 && nRev <= 9999)) { setErr("Informe valores maiores que zero (ex.: 12,00)."); setMsg(""); return; }
    setErr(""); setSaving(true);
    try {
      const next = products.map((x) => (x.id === p.id ? { ...x, priceCliente: nCli, priceRevenda: nRev } : x));
      await save("metanoia_products", next);
      setMsg("Preço salvo!");
      setTimeout(() => setMsg(""), 3000);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!window.confirm("Excluir o sabor “" + p.flavor + "” da loja? Os pedidos já feitos não são alterados. (Para só tirar de venda por um tempo, use Desativar.)")) return;
    await save("metanoia_products", products.filter((x) => x.id !== p.id));
  }
  async function handlePhoto(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const data = await fileToCompressedDataURL(file, 480, 0.6);
      if (data.length > 150000) { setPhotoErr("Foto muito grande. Use uma imagem menor."); return; }
      setPhotoErr("");
      await save("metanoia_products", products.map((x) => (x.id === p.id ? { ...x, photo: data } : x)));
    } catch (err2) {
      setPhotoErr("Não foi possível ler a imagem.");
    }
  }
  async function removePhoto() {
    await save("metanoia_products", products.map((x) => { if (x.id !== p.id) return x; const { photo, ...rest } = x; return rest; }));
  }

  return (
    <div style={{ borderBottom: "1px solid #EFEBDF", paddingBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, flexWrap: "wrap", gap: 8 }}>
        <span style={{ fontWeight: 700, color: "#3D2419", display: "flex", alignItems: "center", gap: 8 }}>
          {(p.photo || FLAVOR_IMAGES[p.flavor]) && <img src={p.photo || FLAVOR_IMAGES[p.flavor]} alt="" style={{ width: 32, height: 32, borderRadius: 6, objectFit: "cover" }} />}
          Brownie {p.flavor}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Badge tone={p.active ? "green" : "gray"}>{p.active ? "ativo" : "inativo"}</Badge>
          <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => onToggleProduct(p.id)}>{p.active ? "Desativar" : "Ativar"}</Btn>
          <label style={{ border: "1px solid #D3D1C7", borderRadius: 8, padding: "4px 10px", fontSize: 12, cursor: "pointer", background: "#fff" }}>
            📷 {p.photo ? "Trocar foto" : "Foto"}
            <input type="file" accept="image/*" onChange={handlePhoto} style={{ display: "none" }} />
          </label>
          {p.photo && <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={removePhoto}>Remover foto</Btn>}
          <Btn variant="danger" style={{ padding: "4px 10px", fontSize: 12 }} onClick={handleDelete}>Excluir</Btn>
        </div>
      </div>
      {photoErr && <div style={{ color: "#C4394A", fontSize: 12, marginTop: 4 }}>{photoErr}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginTop: 8, fontSize: 12, color: "#5F5E5A" }}>
        <label>Preço cliente (R$) <input value={cli} onChange={(e) => setCli(e.target.value)} inputMode="decimal" style={inputStyle} aria-label={"Preço cliente " + p.flavor} /></label>
        <label>Preço revenda (R$) <input value={rev} onChange={(e) => setRev(e.target.value)} inputMode="decimal" style={inputStyle} aria-label={"Preço revenda " + p.flavor} /></label>
        <Btn disabled={!changed || saving} style={{ padding: "6px 14px", fontSize: 12 }} onClick={handleSave}>{saving ? "Salvando…" : "Salvar preço"}</Btn>
        {msg && <span style={{ color: "#27500A" }}>{msg}</span>}
        {err && <span style={{ color: "#C4394A" }}>{err}</span>}
      </div>
    </div>
  );
}

function Adm({ bellRole = "adm", clientInfos = [], orders: ordersRaw, products, stock, resellers, chats, cintaArts, currentEmail, onApproveReseller, onRejectReseller, onToggleProduct, onDeleteOrder, onUpdateStatus, onManualResellerToggle, onMarkPaymentReceived, onCreateTestOrder, onSendChatMessage }) {
  const orders = useMemo(() => applyClientInfos(ordersRaw, clientInfos), [ordersRaw, clientInfos]);
  const [tab, setTab] = useState("visao");
  const [clientSearch, setClientSearch] = useState("");
  const [showManualTools, setShowManualTools] = useState(false);
  const [editingEmail, setEditingEmail] = useState(null);
  const [showCreateOrder, setShowCreateOrder] = useState(false);
  const openIds = useOpenIds();
  const pendingCintas = (cintaArts || []).filter((a) => a.status === "solicitada" || a.status === "em_analise");
  const pendingResellers = resellers.filter((r) => r.status === "pendente");
  const activeResellers = resellers.filter((r) => r.status === "ativo");
  const totalFaturado = orders.filter((o) => o.status !== STATUS_CANCELLED).reduce((s, o) => s + o.total, 0);
  const lowStock = stock.filter((s) => s.qty <= s.min);
  const [numbering, setNumbering] = useState(false);
  const realOrders = orders.filter((o) => !o.isTest);
  const aReceber = realOrders.filter((o) => o.paymentType === "consignado" && o.status !== STATUS_CANCELLED).reduce((s, o) => s + paymentSummary(o).balance, 0);
  const unnumbered = realOrders.filter((o) => o.number == null);
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(dayStart); weekStart.setDate(dayStart.getDate() - ((now.getDay() + 6) % 7));
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const yearStart = new Date(now.getFullYear(), 0, 1);
  const countSince = (from) => realOrders.filter((o) => new Date(o.date) >= from).length;
  async function handleNumberOld() {
    setNumbering(true);
    try {
      const todo = [...unnumbered].sort((a, b) => new Date(a.date) - new Date(b.date));
      for (const o of todo) {
        const n = await nextOrderNumber();
        await saveOrderNumber(o.id, n);
      }
    } catch (e) {
      console.error("numbering error", e);
    } finally {
      setNumbering(false);
    }
  }

  const clientsList = useMemo(() => {
    const map = {};
    orders.forEach((o) => {
      if (!map[o.email]) map[o.email] = { email: o.email, orders: 0, total: 0, lastOrder: null, address: "", whatsapp: "" };
      const c = map[o.email];
      if (o.customerName) c.name = o.customerName;
      c.orders += 1;
      if (o.status !== STATUS_CANCELLED) c.total += o.total;
      if (!c.lastOrder || new Date(o.date) > new Date(c.lastOrder)) {
        c.lastOrder = o.date;
        c.address = o.address;
        c.whatsapp = o.whatsapp;
      }
    });
    resellers.forEach((r) => {
      if (!map[r.email]) map[r.email] = { email: r.email, orders: 0, total: 0, lastOrder: null, address: "", whatsapp: "" };
    });
    clientInfos.forEach((i) => {
      const c = map[i.email];
      if (!c) return;
      if (i.name) c.name = i.name;
      if (i.phone) c.whatsapp = i.phone;
      if (i.address) c.address = i.address;
      if (i.mapsLink) c.mapsLink = i.mapsLink;
    });
    return Object.values(map)
      .map((c) => {
        const r = resellers.find((x) => x.email === c.email);
        return { ...c, resellerStatus: r ? r.status : "cliente final", unitsThisMonth: r ? r.unitsThisMonth : 0 };
      })
      .filter((c) => (c.email + " " + (c.name || "") + " " + (c.whatsapp || "")).toLowerCase().includes(clientSearch.trim().toLowerCase()))
      .sort((a, b) => (b.lastOrder ? new Date(b.lastOrder) : 0) - (a.lastOrder ? new Date(a.lastOrder) : 0));
  }, [orders, resellers, clientSearch, clientInfos]);

  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 18, flexWrap: "wrap" }}>
        <Btn variant={tab === "visao" ? "dark" : "ghost"} onClick={() => setTab("visao")}>Visão geral</Btn>
        <Btn variant={tab === "clientes" ? "dark" : "ghost"} onClick={() => setTab("clientes")}>Clientes e revendedores</Btn>
        <Btn variant={tab === "revendas" ? "dark" : "ghost"} onClick={() => setTab("revendas")}>Revendas ({pendingResellers.length} pendentes)</Btn>
        <Btn variant={tab === "produtos" ? "dark" : "ghost"} onClick={() => setTab("produtos")}>Produtos</Btn>
        <Btn variant={tab === "pedidos" ? "dark" : "ghost"} onClick={() => setTab("pedidos")}>Pedidos</Btn>
        <Btn variant={tab === "entregadores" ? "dark" : "ghost"} onClick={() => setTab("entregadores")}>🛵 Entregadores</Btn>
        <Btn variant={tab === "cintas" ? "dark" : "ghost"} onClick={() => setTab("cintas")}>Cintas ({pendingCintas.length} pendentes)</Btn>
        <Btn variant={tab === "chat" ? "dark" : "ghost"} onClick={() => setTab("chat")}>Chat</Btn>
        <BellToggle role={bellRole} />
      </div>

      {tab === "entregadores" && <CouriersEditor />}

      {tab === "cintas" && <CintaStaffPanel arts={cintaArts || []} />}

      {tab === "chat" && (
        <ChatPanel chats={chats} orders={orders} onSend={(clientEmail, text) => onSendChatMessage(clientEmail, "adm", currentEmail, text)} />
      )}

      {tab === "visao" && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 14 }}>
          <Card><div style={{ fontSize: 12, color: "#8A7A63" }}>Faturamento total</div><div style={{ fontSize: 22, fontWeight: 700, color: "#3D2419" }}>{fmtBRL(totalFaturado)}</div></Card>
          <Card><div style={{ fontSize: 12, color: "#8A7A63" }}>Pedidos</div><div style={{ fontSize: 22, fontWeight: 700, color: "#3D2419" }}>{realOrders.length}</div></Card>
          <Card><div style={{ fontSize: 12, color: "#8A7A63" }}>Revendedores ativos</div><div style={{ fontSize: 22, fontWeight: 700, color: "#3D2419" }}>{activeResellers.length}</div></Card>
          <Card><div style={{ fontSize: 12, color: "#8A7A63" }}>A receber (consignado)</div><div style={{ fontSize: 22, fontWeight: 700, color: aReceber > 0 ? "#C4394A" : "#3D2419" }}>{fmtBRL(aReceber)}</div></Card>
          <Card><div style={{ fontSize: 12, color: "#8A7A63" }}>Ingredientes em falta</div><div style={{ fontSize: 22, fontWeight: 700, color: lowStock.length ? "#C4394A" : "#3D2419" }}>{lowStock.length}</div></Card>
          <Card>
            <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 8 }}>Testar o aviso de novo pedido (usa o som escolhido em “⚙ Som dos avisos”)</div>
            <Btn variant="ghost" style={{ width: "100%" }} onClick={onCreateTestOrder}>🔔 Campainha de teste</Btn>
          </Card>
          <Card style={{ gridColumn: "1 / -1" }}>
            <div style={{ fontSize: 12, color: "#8A7A63", marginBottom: 8 }}>Pedidos que entraram (não conta pedidos de teste)</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 12 }}>
              {[["Hoje", dayStart], ["Esta semana", weekStart], ["Este mês", monthStart], ["Este ano", yearStart]].map(([label, from]) => (
                <div key={label}>
                  <div style={{ fontSize: 12, color: "#8A7A63" }}>{label}</div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: "#3D2419" }}>{countSince(from)}</div>
                </div>
              ))}
            </div>
            {unnumbered.length > 0 && (
              <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "#8A7A63" }}>{unnumbered.length} pedido(s) real(is) ainda sem número.</span>
                <Btn variant="ghost" disabled={numbering} style={{ padding: "4px 10px", fontSize: 12 }} onClick={handleNumberOld}>{numbering ? "Numerando…" : "Numerar pedidos antigos"}</Btn>
              </div>
            )}
          </Card>
        </div>
      )}

      {tab === "clientes" && (
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <input
              placeholder="Buscar por nome, e-mail ou telefone"
              value={clientSearch}
              onChange={(e) => setClientSearch(e.target.value)}
              style={{ padding: 8, borderRadius: 8, border: "1px solid #D3D1C7", minWidth: 220 }}
            />
            <div style={{ display: "flex", gap: 8 }}>
              <Btn variant="ghost" onClick={() => downloadCSV("clientes_revendedores.csv", [
                ["E-mail", "Pedidos", "Total gasto", "Status", "Unidades no mês", "Último endereço", "WhatsApp", "Última compra"],
                ...clientsList.map((c) => [c.email, c.orders, c.total.toFixed(2), c.resellerStatus, c.unitsThisMonth, c.address, c.whatsapp, c.lastOrder ? new Date(c.lastOrder).toLocaleString("pt-BR") : ""]),
              ])}>Exportar XLSX/CSV</Btn>
              <Btn variant="ghost" onClick={() => printReport("Clientes e revendedores", [
                ["E-mail", "Pedidos", "Total gasto", "Status", "Última compra"],
                ...clientsList.map((c) => [c.email, c.orders, fmtBRL(c.total), c.resellerStatus, c.lastOrder ? new Date(c.lastOrder).toLocaleString("pt-BR") : ""]),
              ])}>Imprimir PDF</Btn>
              <Btn variant="ghost" onClick={() => setShowManualTools((v) => !v)}>
                {showManualTools ? "Fechar" : "+ Cliente / pedido antigo"}
              </Btn>
            </div>
          </div>

          {showManualTools && (
            <div>
              <ManualClienteForm />
              <ManualOrderForm products={products} />
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {clientsList.length === 0 && <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhum cliente encontrado.</div>}
            {clientsList.map((c) => (
              <Card key={c.email}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10 }}>
                  <div style={{ display: "flex", gap: 10 }}>
                    <Avatar email={c.name || c.email} size={36} />
                    <div>
                      <div style={{ fontWeight: 700, color: "#3D2419" }}>{c.name || c.email}{isWalkInEmail(c.email) && <> <Badge tone="gold">sem cadastro</Badge></>}{c.name && !isWalkInEmail(c.email) && <span style={{ fontWeight: 400, fontSize: 12, color: "#8A7A63" }}> · {c.email}</span>}</div>
                      <div style={{ fontSize: 12, color: "#8A7A63" }}>
                        {c.orders} pedido(s) · {fmtBRL(c.total)} gastos · {c.address || "sem endereço registrado"} {c.whatsapp && `· ${c.whatsapp}`}
                      </div>
                      <div style={{ fontSize: 12, color: "#8A7A63" }}>
                        {c.lastOrder ? `Última compra: ${new Date(c.lastOrder).toLocaleDateString("pt-BR")}` : "Sem compras ainda"}
                        {c.resellerStatus !== "cliente final" && ` · Unidades no mês: ${c.unitsThisMonth}/${RESELLER_THRESHOLD}`}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Badge tone={c.resellerStatus === "ativo" ? "green" : c.resellerStatus === "pendente" ? "gold" : "gray"}>
                      {c.resellerStatus === "cliente final" ? "cliente final" : `revenda: ${c.resellerStatus}`}
                    </Badge>
                    <Btn variant="ghost" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setEditingEmail(editingEmail === c.email ? null : c.email)}>
                      ✏️ Editar dados
                    </Btn>
                    <Btn
                      variant="ghost"
                      style={{ padding: "4px 10px", fontSize: 12 }}
                      onClick={() => onManualResellerToggle(c.email, c.resellerStatus === "ativo" ? "inativo" : "ativo")}
                    >
                      {c.resellerStatus === "ativo" ? "Remover revenda" : "Tornar revendedor(a)"}
                    </Btn>
                  </div>
                </div>
                {editingEmail === c.email && <ClientEditForm client={c} orders={ordersRaw} onClose={() => setEditingEmail(null)} />}
              </Card>
            ))}
          </div>
        </div>
      )}

      {tab === "revendas" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {resellers.length === 0 && <div style={{ fontSize: 13, color: "#8A7A63" }}>Nenhuma solicitação ainda.</div>}
          {resellers.map((r) => (
            <Card key={r.email}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <div>
                  <div style={{ fontWeight: 700 }}>{r.email}</div>
                  <div style={{ fontSize: 12, color: "#8A7A63" }}>Unidades no mês: {r.unitsThisMonth} / {RESELLER_THRESHOLD} · Solicitado em {new Date(r.requestedAt).toLocaleDateString("pt-BR")}</div>
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <Badge tone={r.status === "ativo" ? "green" : r.status === "pendente" ? "gold" : "gray"}>{r.status}</Badge>
                  {r.status === "pendente" && (
                    <>
                      <Btn onClick={() => onApproveReseller(r.email)}>Aprovar</Btn>
                      <Btn variant="ghost" onClick={() => onRejectReseller(r.email)}>Recusar</Btn>
                    </>
                  )}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {tab === "produtos" && <ProductAdder products={products} />}
      {tab === "produtos" && <CintaFeesEditor />}

      {tab === "produtos" && (
        <Card>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 12, color: "#8A7A63" }}>
              Altere o preço de cada sabor para cliente final e para revenda. A mudança vale para os próximos pedidos; pedidos já feitos mantêm o valor em que foram vendidos.
            </div>
            {products.map((p) => (
              <ProductRow key={p.id} p={p} products={products} onToggleProduct={onToggleProduct} />
            ))}
          </div>
        </Card>
      )}

      {tab === "pedidos" && (
        <div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <Btn variant={showCreateOrder ? "dark" : "primary"} onClick={() => setShowCreateOrder((v) => !v)}>{showCreateOrder ? "Fechar" : "+ Criar pedido"}</Btn>
            <Btn variant="ghost" onClick={() => openIds.expandAll(orders.map((x) => x.id))}>Expandir todos</Btn>
            <Btn variant="ghost" onClick={openIds.collapseAll}>Recolher todos</Btn>
            <Btn variant="ghost" onClick={() => downloadCSV("pedidos_adm.csv", [
              ["Nº", "Data", "Cliente", "Perfil", "Total", "Status", "Pagamento"],
              ...orders.map((o) => [o.number != null ? o.number : "", new Date(o.date).toLocaleString("pt-BR"), orderWho(o), o.role, o.total.toFixed(2), o.status, paymentLabel(o)]),
            ])}>Exportar XLSX/CSV</Btn>
            <Btn variant="ghost" onClick={() => printReport("Relatório geral de pedidos", [
              ["Nº", "Data", "Cliente", "Total", "Status", "Pagamento"],
              ...orders.map((o) => [o.number != null ? o.number : "", new Date(o.date).toLocaleString("pt-BR"), orderWho(o), fmtBRL(o.total), o.status, paymentLabel(o)]),
            ])}>Imprimir PDF</Btn>
          </div>
          {showCreateOrder && <ManualOrderForm products={products} clientInfos={clientInfos} orders={orders} resellers={resellers} mode="novo" onDone={() => setShowCreateOrder(false)} />}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {[...orders].sort((x, y) => new Date(y.date) - new Date(x.date)).map((o) => (
              <OrderCard key={o.id} o={o} products={products} open={openIds.isOpen(o.id)} onToggle={() => openIds.toggle(o.id)} onUpdateStatus={onUpdateStatus} onDeleteOrder={onDeleteOrder} onMarkPaymentReceived={onMarkPaymentReceived} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [settingsRaw, setSettingsRaw] = useState(null);
  const settings = useMemo(() => mergeSettings(settingsRaw), [settingsRaw]);
  return (
    <SettingsContext.Provider value={settings}>
      <AppInner onSettings={setSettingsRaw} />
    </SettingsContext.Provider>
  );
}

function AppInner({ onSettings }) {
  const [authChecked, setAuthChecked] = useState(false);
  const [user, setUser] = useState(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [loading, setLoading] = useState(true);
  const [activeRole, setActiveRole] = useState(null);
  const [products, setProducts] = useState(DEFAULT_PRODUCTS);
  const [orders, setOrders] = useState([]);
  const [resellers, setResellers] = useState([]);
  const [stock, setStock] = useState(DEFAULT_STOCK);
  const [cadastro, setCadastro] = useState(null);
  const [chats, setChats] = useState([]);
  const [cintaArts, setCintaArts] = useState([]);
  const [clientInfos, setClientInfos] = useState([]);

  const email = user ? user.email.toLowerCase() : null;

  // Real Google sign-in via Firebase Auth. Role is still decided purely by
  // which Google account's e-mail logged in — fabricante/estoque/adm are
  // just the three accounts that automatically land on their own panel.
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthChecked(true);
      if (!u) { setActiveRole(null); return; }
      const v = u.email.toLowerCase();
      setActiveRole(v === ADMIN_EMAIL ? "adm" : v === FABRICANTE_EMAIL ? "fabricante" : v === ESTOQUE_EMAIL ? "estoque" : "cliente");
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!email) return;
    (async () => {
      const data = await loadAll();
      if (data.metanoia_products) setProducts(data.metanoia_products);
      else await save("metanoia_products", DEFAULT_PRODUCTS);
      if (data.metanoia_orders) setOrders(data.metanoia_orders);
      if (data.metanoia_chats) setChats(data.metanoia_chats);
      if (data.metanoia_cintaarts) setCintaArts(data.metanoia_cintaarts);
      if (data.metanoia_settings) onSettings(data.metanoia_settings);
      if (data.metanoia_resellers) setResellers(data.metanoia_resellers);
      if (data.metanoia_stock) setStock(data.metanoia_stock);
      else await save("metanoia_stock", DEFAULT_STOCK);
      setLoading(false);
    })();
  }, [email]);

  // Live sync: reflect what any other viewer (fabricante, admin, another
  // client) writes, so a new order/status/stock change shows up here
  // without a reload.
  useEffect(() => {
    if (!email) return;
    return subscribeAll((key, items) => {
      if (key === "metanoia_products") setProducts(items);
      else if (key === "metanoia_orders") setOrders(items);
      else if (key === "metanoia_chats") setChats(items);
      else if (key === "metanoia_cintaarts") setCintaArts(items);
      else if (key === "metanoia_clienteinfo") setClientInfos(items);
      else if (key === "metanoia_settings") onSettings(items);
      else if (key === "metanoia_resellers") setResellers(items);
      else if (key === "metanoia_stock") setStock(items);
    });
  }, [email]);

  // Cadastro (pessoa física/jurídica) gate: client/revenda can't check out
  // until this document exists for their e-mail.
  useEffect(() => {
    if (!email) { setCadastro(null); return; }
    return onSnapshot(
      clienteDocRef(email),
      (snap) => setCadastro(snap.exists() ? stripKind(snap.data()) : null),
      (e) => console.error("cadastro subscribe error", e)
    );
  }, [email]);

  // Alert fabricante/adm about brand-new orders and about client messages in
  // the chat. Both start tracking only after the first load finishes, so
  // what already exists when the panel opens is never announced — only what
  // arrives afterwards.
  const knownOrderIds = useRef(null);
  useEffect(() => {
    if (loading) { knownOrderIds.current = null; return; }
    if (knownOrderIds.current === null) {
      knownOrderIds.current = new Set(orders.map((o) => o.id));
      return;
    }
    const isNew = orders.some((o) => !knownOrderIds.current.has(o.id) && !locallyCreatedOrderIds.has(o.id));
    if (isNew && (activeRole === "fabricante" || activeRole === "adm") && isBellEnabled(activeRole)) {
      playAlert(activeRole, "order");
    }
    knownOrderIds.current = new Set(orders.map((o) => o.id));
  }, [orders, activeRole, loading]);

  const knownChatCounts = useRef(null);
  useEffect(() => {
    if (loading) { knownChatCounts.current = null; return; }
    const counts = Object.fromEntries(chats.map((c) => [c.email, (c.messages || []).length]));
    if (knownChatCounts.current === null) { knownChatCounts.current = counts; return; }
    const clientCalled = hasNewClientMessage(knownChatCounts.current, chats);
    if (clientCalled && (activeRole === "fabricante" || activeRole === "adm") && isBellEnabled(activeRole)) {
      playAlert(activeRole, "chat");
    }
    knownChatCounts.current = counts;
  }, [chats, activeRole, loading]);

  // First click anywhere unlocks browser audio for the bell sounds.
  useEffect(() => {
    const unlock = () => { getAudioCtx(); };
    window.addEventListener("pointerdown", unlock, { once: true });
    return () => window.removeEventListener("pointerdown", unlock);
  }, []);

  const myResellerInfo = useMemo(() => resellers.find((r) => r.email === email), [resellers, email]);

  async function handleLogin() {
    setLoginError("");
    setLoggingIn(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      console.error("google sign-in error", e);
      if (e && e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") {
        setLoginError(`Não foi possível entrar com o Google (${e && e.code ? e.code : "erro desconhecido"}). Tente novamente.`);
      }
    } finally {
      setLoggingIn(false);
    }
  }

  async function handleLogout() {
    await signOut(auth);
    setLoading(true);
  }

  async function handlePlaceOrder(rawOrder) {
    const order = await assignOrderNumber(rawOrder);
    const next = [...orders, order];
    setOrders(next);
    await saveOrder(order);

    if (order.role === "cliente") {
      const units = order.items.reduce((s, i) => s + i.qty, 0);
      const idx = resellers.findIndex((r) => r.email === order.email);
      let nextResellers = [...resellers];
      if (idx >= 0) {
        const r = { ...nextResellers[idx] };
        const sameMonth = r.lastPurchase && new Date(r.lastPurchase).getMonth() === new Date().getMonth() && new Date(r.lastPurchase).getFullYear() === new Date().getFullYear();
        r.unitsThisMonth = sameMonth ? r.unitsThisMonth + units : units;
        r.lastPurchase = order.date;
        nextResellers[idx] = r;
        setResellers(nextResellers);
        await save("metanoia_resellers", nextResellers);
      }
    }
  }

  async function handleUpdateStatus(orderId, status) {
    const next = orders.map((o) => (o.id === orderId ? { ...o, status, statusUpdatedAt: new Date().toISOString() } : o));
    setOrders(next);
    await saveOrder(next.find((o) => o.id === orderId));
  }

  async function handleConfirmDelivery(orderId, photoDataUrl) {
    const next = orders.map((o) => (o.id === orderId ? { ...o, status: "Pedido entregue", statusUpdatedAt: new Date().toISOString(), deliveryPhoto: photoDataUrl } : o));
    setOrders(next);
    await saveOrder(next.find((o) => o.id === orderId));
  }

  async function handleDeleteOrder(orderId) {
    const next = orders.filter((o) => o.id !== orderId);
    setOrders(next);
    await deleteOrderDoc(orderId);
  }

  async function handleCreateTestOrder() {
    const order = {
      id: uid(),
      email: "teste@campainha.com",
      role: "cliente",
      items: [{ productId: "teste", flavor: "Campainha de teste", qty: 1, unitPrice: 0 }],
      total: 0,
      address: "Pedido de teste — pode excluir",
      whatsapp: "-",
      status: STATUS_FLOW[0],
      date: new Date().toISOString(),
      isTest: true,
    };
    setOrders([...orders, order]);
    await saveOrder(order);
  }

  async function handleSendChatMessage(clientEmail, from, senderEmail, text) {
    const msg = { from, email: senderEmail, text, at: new Date().toISOString() };
    const idx = chats.findIndex((c) => c.email === clientEmail);
    let next;
    if (idx >= 0) {
      const updated = { ...chats[idx], messages: [...(chats[idx].messages || []), msg], updatedAt: msg.at };
      next = chats.map((c, i) => (i === idx ? updated : c));
    } else {
      next = [...chats, { email: clientEmail, messages: [msg], updatedAt: msg.at }];
    }
    setChats(next);
    await sendChatMessage(clientEmail, from, senderEmail, text);
  }

  async function handleMarkPaymentReceived(orderId) {
    const target = orders.find((o) => o.id === orderId);
    if (!target) return;
    const sm = paymentSummary(target);
    if (sm.balance <= 0.005) return;
    await saveOrderPayments(target, [...sm.payments, { id: uid(), amount: sm.balance, at: new Date().toISOString(), note: "Pagamento do saldo" }]);
  }

  async function handleSubmitSalesReport(orderId, items) {
    const target = orders.find((o) => o.id === orderId);
    if (!target) return;
    const updated = { ...target, salesReport: { items, reportedAt: new Date().toISOString() } };
    setOrders(orders.map((o) => (o.id === orderId ? updated : o)));
    await saveOrder(updated);
  }

  async function handleRequestReseller(em) {
    const next = [...resellers.filter((r) => r.email !== em), { email: em, status: "pendente", unitsThisMonth: 0, requestedAt: new Date().toISOString(), lastPurchase: null }];
    setResellers(next);
    await save("metanoia_resellers", next);
  }

  async function handleApproveReseller(em) {
    const next = resellers.map((r) => (r.email === em ? { ...r, status: "ativo", activatedAt: new Date().toISOString() } : r));
    setResellers(next);
    await save("metanoia_resellers", next);
  }

  async function handleRejectReseller(em) {
    const next = resellers.map((r) => (r.email === em ? { ...r, status: "inativo" } : r));
    setResellers(next);
    await save("metanoia_resellers", next);
  }

  async function handleManualResellerToggle(em, status) {
    const exists = resellers.find((r) => r.email === em);
    let next;
    if (exists) {
      next = resellers.map((r) => (r.email === em ? { ...r, status, ...(status === "ativo" ? { activatedAt: new Date().toISOString() } : {}) } : r));
    } else {
      next = [...resellers, { email: em, status, unitsThisMonth: 0, requestedAt: new Date().toISOString(), lastPurchase: null, activatedAt: status === "ativo" ? new Date().toISOString() : null }];
    }
    setResellers(next);
    await save("metanoia_resellers", next);
  }

  async function handleUpdateStock(id, patch) {
    const next = stock.map((s) => (s.id === id ? { ...s, ...patch } : s));
    setStock(next);
    await save("metanoia_stock", next);
  }
  async function handleAddIngredient(ing) {
    const next = [...stock, ing];
    setStock(next);
    await save("metanoia_stock", next);
  }
  async function handleRemoveIngredient(id) {
    const next = stock.filter((s) => s.id !== id);
    setStock(next);
    await save("metanoia_stock", next);
  }
  async function handleToggleProduct(id) {
    const next = products.map((p) => (p.id === id ? { ...p, active: !p.active } : p));
    setProducts(next);
    await save("metanoia_products", next);
  }

  // auto-expire resellers past 30 days without purchase
  useEffect(() => {
    if (!resellers.length) return;
    const expired = resellers.filter((r) => r.status === "ativo" && r.lastPurchase && daysAgo(r.lastPurchase) > RESELLER_EXPIRY_DAYS);
    if (expired.length) {
      (async () => {
        const next = resellers.map((r) => (expired.find((e) => e.email === r.email) ? { ...r, status: "inativo", unitsThisMonth: 0 } : r));
        setResellers(next);
        await save("metanoia_resellers", next);
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resellers.length]);

  if (!authChecked) {
    return <div style={{ minHeight: 400, display: "flex", alignItems: "center", justifyContent: "center", color: "#8A7A63" }}>Carregando…</div>;
  }

  if (!user) {
    return (
      <div style={{ fontFamily: "system-ui, sans-serif", background: "#FAF6EF", padding: 24, borderRadius: 16 }}>
        <Login onLogin={handleLogin} loggingIn={loggingIn} loginError={loginError} />
      </div>
    );
  }

  if (loading) {
    return <div style={{ minHeight: 400, display: "flex", alignItems: "center", justifyContent: "center", color: "#8A7A63" }}>Carregando…</div>;
  }

  const canSwitchToRevenda = myResellerInfo && myResellerInfo.status === "ativo";

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", background: "#FAF6EF", padding: 24, borderRadius: 16, minHeight: 500 }}>
      <Header email={email} role={activeRole} photoURL={user.photoURL} onLogout={handleLogout} />

      {(activeRole === "cliente" || activeRole === "revenda") && canSwitchToRevenda && email !== ADMIN_EMAIL && email !== FABRICANTE_EMAIL && email !== ESTOQUE_EMAIL && (
        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
          <Btn variant={activeRole === "cliente" ? "dark" : "ghost"} onClick={() => setActiveRole("cliente")} style={{ padding: "6px 14px", fontSize: 13 }}>Acesso cliente</Btn>
          <Btn variant={activeRole === "revenda" ? "dark" : "ghost"} onClick={() => setActiveRole("revenda")} style={{ padding: "6px 14px", fontSize: 13 }}>Acesso revenda</Btn>
        </div>
      )}

      {(activeRole === "cliente" || activeRole === "revenda") && (
        <Storefront
          email={email}
          role={activeRole}
          products={products}
          orders={orders}
          resellerInfo={myResellerInfo}
          cadastro={cadastro}
          onSaveCadastro={(data) => saveCliente(email, data)}
          onPlaceOrder={handlePlaceOrder}
          onRequestReseller={handleRequestReseller}
          onConfirmDelivery={handleConfirmDelivery}
          onSubmitSalesReport={handleSubmitSalesReport}
          chats={chats}
          cintaArts={cintaArts}
          onSendChatMessage={handleSendChatMessage}
        />
      )}

      {activeRole === "fabricante" && (
        <Fabricante
          clientInfos={clientInfos}
          orders={orders}
          products={products}
          stock={stock}
          resellers={resellers}
          onUpdateStatus={handleUpdateStatus}
          onApproveReseller={handleApproveReseller}
          onRejectReseller={handleRejectReseller}
          onToggleProduct={handleToggleProduct}
          onDeleteOrder={handleDeleteOrder}
          onManualResellerToggle={handleManualResellerToggle}
          onMarkPaymentReceived={handleMarkPaymentReceived}
          onCreateTestOrder={handleCreateTestOrder}
          chats={chats}
          cintaArts={cintaArts}
          currentEmail={email}
          onSendChatMessage={handleSendChatMessage}
        />
      )}

      {activeRole === "adm" && (
        <div>
          <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
            <Btn variant="ghost" onClick={() => setActiveRole("estoque")} style={{ padding: "6px 14px", fontSize: 13 }}>Ir para controle de estoque</Btn>
          </div>
          <Adm
            clientInfos={clientInfos}
            orders={orders}
            products={products}
            stock={stock}
            resellers={resellers}
            onApproveReseller={handleApproveReseller}
            onRejectReseller={handleRejectReseller}
            onToggleProduct={handleToggleProduct}
            onDeleteOrder={handleDeleteOrder}
            onUpdateStatus={handleUpdateStatus}
            onManualResellerToggle={handleManualResellerToggle}
            onMarkPaymentReceived={handleMarkPaymentReceived}
            onCreateTestOrder={handleCreateTestOrder}
            chats={chats}
            cintaArts={cintaArts}
            currentEmail={email}
            onSendChatMessage={handleSendChatMessage}
          />
        </div>
      )}

      {activeRole === "estoque" && (
        <div>
          {email === ADMIN_EMAIL && (
            <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
              <Btn variant="ghost" onClick={() => setActiveRole("adm")} style={{ padding: "6px 14px", fontSize: 13 }}>Voltar ao painel adm</Btn>
            </div>
          )}
          <Estoque
            stock={stock}
            products={products}
            onUpdateStock={handleUpdateStock}
            onAddIngredient={handleAddIngredient}
            onRemoveIngredient={handleRemoveIngredient}
            onToggleProduct={handleToggleProduct}
          />
        </div>
      )}
    </div>
  );
}
