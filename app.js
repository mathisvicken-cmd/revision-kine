// Révisions Kiné — appli de QCM hors ligne (PWA), données stockées sur l'appareil (IndexedDB)
// Fichier unique, sans framework : état en mémoire + écriture immédiate dans IndexedDB.

/* ---------- utilitaires ---------- */
const $app = document.getElementById('app');
const $nav = document.getElementById('nav');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const L = i => 'ABCDEFGHIJ'[i];
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const pct = (a, b) => b ? Math.round(100 * a / b) : 0;
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
let toastEl = null;
function toast(msg, ms = 2600) {
  if (toastEl) toastEl.remove();
  const t = toastEl = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 260); }, ms);
}

/* ---------- base de données (IndexedDB) ---------- */
const STORES = ['matieres', 'cours', 'questions', 'annales', 'files', 'kv'];
let db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('revikine', 1);
    r.onupgradeneeded = () => { for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, { keyPath: s === 'files' || s === 'kv' ? 'k' : 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
const tx = (store, mode, fn) => new Promise((res, rej) => { const t = db.transaction(store, mode); const st = t.objectStore(store); const out = fn(st); t.oncomplete = () => res(out && out.result !== undefined ? out.result : out); t.onerror = () => rej(t.error); });
const dbAll = s => new Promise((res, rej) => { const r = db.transaction(s).objectStore(s).getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const dbGet = (s, k) => new Promise((res, rej) => { const r = db.transaction(s).objectStore(s).get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const put = (s, v) => tx(s, 'readwrite', st => st.put(v));
const del = (s, k) => tx(s, 'readwrite', st => st.delete(k));
async function putMany(s, arr) { await tx(s, 'readwrite', st => { for (const v of arr) st.put(v); }); }

/* ---------- état ---------- */
const S = { matieres: [], cours: [], questions: [], annales: [], set: { apiKey: '', model: '', models: [] } };
const saveSet = () => put('kv', { k: 'settings', v: S.set });
const qOfCours = id => S.questions.filter(q => q.coursId === id);
const coursOfMat = id => S.cours.filter(c => c.matiereId === id).sort((a, b) => a.titre.localeCompare(b.titre, 'fr'));
const matOf = q => { const c = S.cours.find(c => c.id === q.coursId); return c ? S.matieres.find(m => m.id === c.matiereId) : null; };
const coursOf = q => S.cours.find(c => c.id === q.coursId);
const erreurs = () => S.questions.filter(q => q.stats && q.stats.last === false);
const isRight = (q, sel) => q.propositions.every((p, i) => !!p.vrai === sel.has(i)); // barème tout ou rien
function record(q, ok) { q.stats = q.stats || { n: 0, ok: 0 }; q.stats.n++; if (ok) q.stats.ok++; q.stats.last = ok; q.stats.at = Date.now(); put('questions', q); }
function statsOf(qs) { const seen = qs.filter(q => q.stats); const okNow = seen.filter(q => q.stats.last).length; return { total: qs.length, seen: seen.length, ok: okNow, err: seen.length - okNow, rate: pct(okNow, seen.length) }; }

/* ---------- PDF (pdf.js chargé à la demande) ---------- */
// pdf.js 3.11 (version « legacy » : compatible avec les anciens iPhone), chargé à la demande
let pdfjsP = null;
function PDF() {
  if (!pdfjsP) pdfjsP = new Promise((res, rej) => {
    if (window.pdfjsLib) return res(window.pdfjsLib);
    const s = document.createElement('script'); s.src = './vendor/pdf3.min.js';
    s.onload = () => { const lib = window.pdfjsLib || window['pdfjs-dist/build/pdf']; if (!lib) { pdfjsP = null; return rej(new Error('pdf.js absent')); } lib.GlobalWorkerOptions.workerSrc = './vendor/pdf3.worker.min.js'; res(lib); };
    s.onerror = () => { pdfjsP = null; rej(new Error('pdf.js non chargé')); };
    document.head.appendChild(s);
  });
  return pdfjsP;
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('délai dépassé')), ms))]);
// lecture d'un fichier choisi : le contenu est gardé en ArrayBuffer (plus fiable que Blob dans IndexedDB sur iPhone)
async function readFile(f) {
  const buf = await f.arrayBuffer();
  const head = new TextDecoder('latin1').decode(new Uint8Array(buf.slice(0, 1024)));
  const kind = head.includes('%PDF') ? 'pdf' : (/^image\//.test(f.type) || /\.(jpe?g|png|gif|webp|heic|heif)$/i.test(f.name)) ? 'image' : 'other';
  return { buf, kind, type: f.type || (kind === 'pdf' ? 'application/pdf' : 'application/octet-stream'), name: f.name || '' };
}
// fichier enregistré (gère aussi l'ancien format { blob })
async function getFile(k) {
  const r = await dbGet('files', k); if (!r) return null;
  if (r.buf) return r;
  if (r.blob) return { k, buf: await r.blob.arrayBuffer(), kind: 'pdf', type: r.blob.type || 'application/pdf', name: '' };
  return null;
}
const fileBlob = r => new Blob([r.buf], { type: r.type || '' });
const openPdf = async buf => withTimeout((await PDF()).getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false }).promise, 30000);
const docCache = new Map(), pageCache = new Map();
async function pdfDoc(coursId) {
  if (docCache.has(coursId)) return docCache.get(coursId);
  const r = await getFile(coursId); if (!r || r.kind !== 'pdf') return null;
  const p = openPdf(r.buf).catch(() => { docCache.delete(coursId); return null; });
  docCache.set(coursId, p); return p;
}
const toDataURL = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(b); });
async function pageImage(coursId, n) {
  const key = coursId + ':' + n; if (pageCache.has(key)) return pageCache.get(key);
  const r = await getFile(coursId); if (!r) return null;
  if (r.kind === 'image') { if (n !== 1) return null; const out = { crop: null, full: await toDataURL(fileBlob(r)) }; pageCache.set(key, out); return out; }
  const doc = await pdfDoc(coursId); if (!doc || n < 1 || n > doc.numPages) return null;
  const page = await doc.getPage(n); const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: Math.min(2.2, 1300 / v1.width) });
  const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
  await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
  const full = cv.toDataURL('image/jpeg', 0.82);
  // recherche de la plus grande image de la page pour la recadrer (sinon page entière)
  let crop = null;
  try {
    const { OPS, Util } = await PDF(); const ol = await page.getOperatorList();
    let ctm = [1, 0, 0, 1, 0, 0]; const stack = []; const boxes = [];
    for (let i = 0; i < ol.fnArray.length; i++) {
      const f = ol.fnArray[i], a = ol.argsArray[i];
      if (f === OPS.save) stack.push(ctm.slice());
      else if (f === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
      else if (f === OPS.transform) ctm = Util.transform(ctm, a);
      else if (f === OPS.paintImageXObject || f === OPS.paintInlineImageXObject || f === OPS.paintImageXObjectRepeat) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => vp.convertToViewportPoint(ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]));
        const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
        boxes.push([Math.max(0, Math.min(...xs)), Math.max(0, Math.min(...ys)), Math.min(cv.width, Math.max(...xs)), Math.min(cv.height, Math.max(...ys))]);
      }
    }
    const area = b => (b[2] - b[0]) * (b[3] - b[1]);
    const big = boxes.filter(b => area(b) > 0.02 * cv.width * cv.height && area(b) < 0.9 * cv.width * cv.height).sort((a, b) => area(b) - area(a))[0];
    if (big) {
      const m = 12, x = Math.max(0, big[0] - m), y = Math.max(0, big[1] - m), w = Math.min(cv.width, big[2] + m) - x, h = Math.min(cv.height, big[3] + m) - y;
      const c2 = document.createElement('canvas'); c2.width = w; c2.height = h; c2.getContext('2d').drawImage(cv, x, y, w, h, 0, 0, w, h);
      crop = c2.toDataURL('image/jpeg', 0.88);
    }
  } catch (e) { /* recadrage impossible : page entière */ }
  const out = { crop, full }; pageCache.set(key, out); return out;
}
// texte d'un PDF (src = fichier choisi ou fichier enregistré)
async function pdfText(src, maxChars = 200000) {
  const buf = src.buf || await src.arrayBuffer();
  const doc = await openPdf(buf);
  let out = '';
  for (let i = 1; i <= doc.numPages && out.length < maxChars; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    out += `\n[Page ${i}]\n` + tc.items.map(it => (it.str || '') + (it.hasEOL ? '\n' : ' ')).join('').replace(/[ \t]+/g, ' ');
  }
  return { text: out.slice(0, maxChars), pages: doc.numPages };
}
const blobToB64 = b => toDataURL(b).then(u => u.split(',')[1]);
const b64ToBuf = b => Uint8Array.from(atob(b), c => c.charCodeAt(0)).buffer;

/* ---------- prompt de génération ---------- */
function annalesText(matiereId) {
  const own = S.annales.filter(a => !a.matiereId || a.matiereId === matiereId);
  return own.map(a => `--- ${a.nom} ---\n${a.texte}`).join('\n\n').slice(0, 14000);
}
function buildPrompt(cours, n, { copy = false, courseText = '' } = {}) {
  const mat = S.matieres.find(m => m.id === cours.matiereId);
  const exist = qOfCours(cours.id).map(q => '- ' + q.enonce + ' / ' + (q.propositions[0]?.texte || '')).slice(0, 120).join('\n');
  const ann = annalesText(cours.matiereId);
  return `Tu es enseignant en Institut de Formation en Masso-Kinésithérapie (IFMK) et tu rédiges des QCM d'examen.

COURS : « ${cours.titre} »${mat ? ` (matière : ${mat.nom})` : ''}.
${copy ? (courseText ? 'Le texte du cours est fourni à la fin de ce message (les marqueurs [Page n] indiquent les pages du PDF).' : 'Le cours est joint en PDF à ce message.') : 'Le cours est le PDF joint.'}

TÂCHE : rédige ${n} QCM en français, construits UNIQUEMENT à partir de ce cours. N'invente aucune information absente du cours.

RÈGLES DES QCM (format de l'examen) :
- Chaque question = un énoncé court (thème ou début de phrase, éventuellement « Vrai ou faux : ») puis exactement 5 propositions (A à E).
- Au moins 1 proposition vraie ; le nombre de propositions vraies est libre (de 1 à 5) et doit varier de façon imprévisible d'une question à l'autre. Barème tout ou rien.
- NIVEAU : globalement assez élevé, comme un bon entraînement d'examen, mais pas impossible. Répartition à mélanger au hasard dans la série : environ 20 % de questions faciles (notions de base, définitions), 55 % de niveau moyen (détails importants du cours), 25 % difficiles (détails précis, chiffres, classifications, pièges fins).
- PIÈGES : les fausses propositions doivent être plausibles, à la manière des annales : inversion (abduction/adduction, interne/externe, médial/latéral, flexion/extension), chiffre, âge ou durée modifié, nom de manœuvre, de signe ou de classification échangé, généralisation abusive (« toujours », « obligatoirement », « uniquement »). Les pièges fins (un seul détail qui change) sont réservés surtout aux questions difficiles ; dans les questions faciles et moyennes, l'erreur doit être repérable par quelqu'un qui connaît bien son cours.
- Aucune proposition absurde, mais pas de formulation volontairement ambiguë ou trompeuse : chaque proposition doit être clairement vraie ou clairement fausse d'après le cours.
- Couvrir tout le cours, en priorité les notions signalées importantes (« ++ », « +++ », « à retenir », « QCM », définitions, chiffres, classifications, manœuvres, traitements).
- Pas de question en double avec la liste existante ci-dessous.

CORRECTION (pour chaque question) :
- "explication" de chaque proposition : 1 à 2 phrases qui disent pourquoi elle est vraie ou fausse, en rétablissant la notion exacte du cours.
- "explication" générale : 2 à 3 phrases de synthèse à retenir.
- "page" : numéro de page du PDF où se trouve la notion.
- "figure_page" : numéro de page du PDF contenant une figure, un schéma ou une image du cours qui illustre utilement la correction ; 0 s'il n'y en a pas ou si ce n'est pas utile.
- "image_wikimedia" : si figure_page vaut 0 mais qu'une image aiderait vraiment (anatomie, position, schéma), 2 à 5 mots-clés EN ANGLAIS pour chercher une illustration sur Wikimedia Commons (ex. "hip joint anatomy") ; sinon "".
${ann ? `
EXEMPLES D'ANNALES (imite leur style, leur longueur et leur niveau de difficulté) :
${ann}
` : ''}
QUESTIONS DÉJÀ EXISTANTES (ne pas refaire) :
${exist || '(aucune)'}
${copy ? `
FORMAT DE RÉPONSE : réponds UNIQUEMENT avec du JSON valide, sans aucun texte avant ou après, exactement selon cette structure :
{"questions":[{"enonce":"...","propositions":[{"texte":"...","vrai":true,"explication":"..."},{"texte":"...","vrai":false,"explication":"..."},{"texte":"...","vrai":false,"explication":"..."},{"texte":"...","vrai":true,"explication":"..."},{"texte":"...","vrai":false,"explication":"..."}],"explication":"...","page":3,"figure_page":3,"image_wikimedia":""}]}
` : ''}${courseText ? `\nTEXTE DU COURS :\n${courseText}` : ''}`;
}

/* ---------- import / validation des QCM ---------- */
function parseAI(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  const a = s.search(/[\[{]/); if (a > 0) s = s.slice(a);
  const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']')); if (end > 0) s = s.slice(0, end + 1);
  let data; try { data = JSON.parse(s); } catch (e) { throw new Error("La réponse n'est pas du JSON lisible. Vérifie que tu as tout copié, du premier { au dernier }."); }
  const arr = Array.isArray(data) ? data : (data.questions || data.qcm || []);
  if (!Array.isArray(arr) || !arr.length) throw new Error('Aucune question trouvée dans la réponse.');
  return arr;
}
const truthy = v => v === true || /^(true|vrai|v|oui|1)$/i.test(String(v).trim());
function addQuestions(coursId, arr) {
  const known = new Set(qOfCours(coursId).map(q => norm(q.enonce + q.propositions.map(p => p.texte).join(''))));
  const added = []; let skipped = 0;
  for (const r of arr) {
    const props = (r.propositions || r.options || []).map(p => typeof p === 'string' ? { texte: p, vrai: false, explication: '' } : { texte: String(p.texte ?? p.text ?? ''), vrai: truthy(p.vrai ?? p.correct), explication: String(p.explication ?? p.explanation ?? '') }).filter(p => p.texte);
    const enonce = String(r.enonce ?? r.question ?? '').trim();
    if (!enonce || props.length < 2 || !props.some(p => p.vrai)) { skipped++; continue; }
    const key = norm(enonce + props.map(p => p.texte).join(''));
    if (known.has(key)) { skipped++; continue; } known.add(key);
    added.push({ id: uid(), coursId, enonce, propositions: props, explication: String(r.explication || ''), page: +r.page || 0, figure_page: +r.figure_page || 0, image_wikimedia: String(r.image_wikimedia || ''), createdAt: Date.now() });
  }
  S.questions.push(...added); putMany('questions', added);
  return { added: added.length, skipped };
}

/* ---------- images Wikimedia (si pas de figure dans le cours) ---------- */
async function wikimedia(q) {
  if (q.wiki) return q.wiki;
  if (!q.image_wikimedia || !navigator.onLine) return null;
  try {
    const u = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrnamespace=6&gsrlimit=6&prop=imageinfo&iiprop=url&iiurlwidth=900&gsrsearch=' + encodeURIComponent(q.image_wikimedia);
    const j = await (await fetch(u)).json();
    const pages = Object.values(j.query?.pages || {}).sort((a, b) => a.index - b.index).filter(p => p.imageinfo?.[0]?.thumburl && /\.(png|jpe?g|svg|gif)$/i.test(p.title));
    if (!pages.length) return null;
    q.wiki = { url: pages[0].imageinfo[0].thumburl, page: pages[0].imageinfo[0].descriptionurl, title: pages[0].title.replace(/^File:/, '') };
    put('questions', q); return q.wiki;
  } catch { return null; }
}


/* ---------- icônes (traits, style Feather) ---------- */
const I = (d, w = 2) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const IC = {
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  err: '<circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
  exam: '<path d="M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1z"/><path d="M16 6h2a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2"/><path d="M8.5 13l2.5 2.5 4.5-5"/>',
  stats: '<path d="M6 20V12M12 20V4M18 20v-6"/>',
  cog: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', back: '<path d="M15 18l-6-6 6-6"/>', chev: '<path d="M9 18l6-6-6-6"/>', x: '<path d="M18 6L6 18M6 6l12 12"/>',
  more: '<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>',
  check: '<path d="M20 6L9 17l-5-5"/>', file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  clip: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
  spark: '<path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z"/>', list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  redo: '<path d="M1 4v6h6"/><path d="M3.5 15a9 9 0 1 0 2.1-9.4L1 10"/>', flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
  expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>', up: '<path d="M18 15l-6-6-6 6"/>', down: '<path d="M6 9l6 6 6-6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>'
};
const COLORS = ['#e0434f', '#2f6fec', '#10a37f', '#7c4dff', '#f07b1d', '#0ea5c6', '#d6408f', '#5b8c1a'];
const colorOf = id => COLORS[[...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
const initials = s => (String(s).match(/UE ?\d+/i)?.[0].replace(/\s/, '') || String(s).split(/\s+/).filter(w => w.length > 2).slice(0, 2).map(w => w[0]).join('')).toUpperCase().slice(0, 4);
function ring(p, size = 64, stroke = 7, color = 'var(--ok)') {
  const r = (size - stroke) / 2, c = 2 * Math.PI * r;
  return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--card2)" stroke-width="${stroke}"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c}" data-off="${c * (1 - p / 100)}" transform="rotate(-90 ${size / 2} ${size / 2})"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="central" font-size="${size / 4.2}" font-weight="800" fill="currentColor">${p}%</text></svg>`;
}
const animateRings = animated => {
  const set = () => document.querySelectorAll('.ring circle[data-off]').forEach(c => { if (!animated) c.style.transition = 'none'; c.style.strokeDashoffset = c.dataset.off; });
  animated ? requestAnimationFrame(() => requestAnimationFrame(set)) : set();
};
const bar = r => `<div class="bar"><i style="width:${r}%"></i></div>`;
const chev = I(IC.chev, 2.2).replace('<svg', '<svg class="chev"');

/* ---------- moteur de rendu ---------- */
let A = {}, ai = 0;
const on = fn => { const k = 'a' + (ai++); A[k] = fn; return k; };
document.addEventListener('click', e => { const el = e.target.closest('[data-a]'); if (el && A[el.dataset.a]) { e.preventDefault(); A[el.dataset.a](el, e); } });
let view = { name: 'home' }, hist = [], anim = '';
function go(name, p = {}, push = true) { if (push) hist.push(view); view = { name, ...p }; anim = push ? 'v-push' : 'v-fade'; render(); scrollTo(0, 0); }
function back() { view = hist.pop() || { name: 'home' }; anim = 'v-back'; render(); }
const TABS = ['home', 'erreurs', 'examSetup', 'stats', 'settings'];
const rootTab = () => ({ matiere: 'home', cours: 'home', questions: 'home', examResult: 'examSetup' }[view.name] || view.name);
function tab(name, dir) { if (view.name === name && !hist.length) return; const d = dir || (TABS.indexOf(name) > TABS.indexOf(rootTab()) ? 'v-push' : 'v-back'); hist = []; view = { name }; anim = d; render(); scrollTo(0, 0); }
let timerId = null;
function render() {
  clearInterval(timerId); A = {}; ai = 0;
  const v = VIEWS[view.name] || VIEWS.home;
  $app.innerHTML = v(view);
  // la barre d'action est sortie de #app pour rester fixe pendant les animations
  document.querySelectorAll('body > .actionbar').forEach(x => x.remove());
  const ab = $app.querySelector('.actionbar'); if (ab) document.body.appendChild(ab);
  $app.classList.toggle('quizmode', ['quiz', 'exam'].includes(view.name));
  const animated = !!anim;
  clearTimeout(render.t); $app.classList.remove('v-push', 'v-back', 'v-fade');
  if (animated) { void $app.offsetWidth; $app.classList.add(anim); anim = ''; render.t = setTimeout(() => $app.classList.remove('v-push', 'v-back', 'v-fade'), 700); }
  renderNav(); animateRings(animated); flashId = null;
  if (v.after) v.after(view);
}
const top = (backLabel, right = '') => `<div class="top">${backLabel ? `<button class="backb" data-a="${on(back)}">${I(IC.back, 2.4)}${esc(backLabel)}</button>` : ''}<span class="sp"></span>${right}</div>`;
function renderNav() {
  const hide = ['quiz', 'exam'].includes(view.name); $nav.classList.toggle('hide', hide); if (hide) return;
  const root = { home: 'home', matiere: 'home', cours: 'home', questions: 'home', erreurs: 'erreurs', examSetup: 'examSetup', examResult: 'examSetup', stats: 'stats', settings: 'settings' }[view.name] || 'home';
  const nE = erreurs().length;
  const tabs = [['home', 'Cours', IC.book], ['erreurs', 'Erreurs', IC.err], ['examSetup', 'Examen', IC.exam], ['stats', 'Stats', IC.stats], ['settings', 'Réglages', IC.cog]];
  $nav.innerHTML = tabs.map(([v, t, ic]) => `<button class="${root === v ? 'on' : ''}" data-a="${on(() => tab(v))}">${I(ic, root === v ? 2.2 : 1.8)}${v === 'erreurs' && nE ? `<span class="badge">${nE}</span>` : ''}${t}</button>`).join('');
}

/* ---------- glisser vers le bas pour fermer ---------- */
function dragDown(panel, zone, onClose, fadeEl) {
  let y0 = null, dy = 0, t0 = 0;
  zone.addEventListener('touchstart', e => {
    if (e.target.closest('input,textarea,select') || (panel.scrollTop > 0 && !e.target.closest('.vhead'))) { y0 = null; return; }
    y0 = e.touches[0].clientY; dy = 0; t0 = Date.now();
  }, { passive: true });
  zone.addEventListener('touchmove', e => {
    if (y0 === null) return; dy = e.touches[0].clientY - y0;
    if (dy <= 0) { panel.style.transform = ''; return; }
    e.preventDefault(); panel.style.transition = 'none'; panel.style.transform = `translateY(${dy}px)`;
    if (fadeEl) fadeEl.style.backgroundColor = `rgba(10,12,16,${Math.max(0, .42 - dy / 900)})`;
  }, { passive: false });
  zone.addEventListener('touchend', () => {
    if (y0 === null) return; y0 = null; const v = dy / Math.max(1, Date.now() - t0);
    panel.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1)';
    if (dy > 110 || (dy > 40 && v > .5)) { panel.style.transform = 'translateY(105%)'; if (fadeEl) { fadeEl.style.transition = 'background-color .25s'; fadeEl.style.backgroundColor = 'rgba(10,12,16,0)'; } setTimeout(onClose, 200); }
    else { panel.style.transform = ''; if (fadeEl) fadeEl.style.backgroundColor = ''; }
  });
}

/* ---------- glisser horizontalement entre les pages ---------- */
function swipeTarget(dx) {
  const n = view.name;
  if (n === 'exam') return dx > 0 ? (ses.i > 0 ? () => examGo(ses.i - 1) : null) : (ses.i < ses.ids.length - 1 ? () => examGo(ses.i + 1) : null);
  if (n === 'quiz') return dx < 0 && ses?.done && ses.i < ses.ids.length ? nextQ : null;
  if (dx > 0) { if (hist.length) return back; const i = TABS.indexOf(rootTab()); return i > 0 ? () => tab(TABS[i - 1], 'v-back') : null; }
  if (hist.length) return null; const i = TABS.indexOf(rootTab()); return i < TABS.length - 1 ? () => tab(TABS[i + 1], 'v-push') : null;
}
let sw = null;
document.addEventListener('touchstart', e => {
  if (document.querySelector('.ov,.viewer') || e.target.closest('input,textarea,select,nav')) { sw = null; return; }
  const t = e.touches[0]; sw = { x: t.clientX, y: t.clientY, t: Date.now(), dx: 0, lock: null };
}, { passive: true });
document.addEventListener('touchmove', e => {
  if (!sw) return; const t = e.touches[0], dx = t.clientX - sw.x, dy = t.clientY - sw.y;
  if (sw.lock === null && (Math.abs(dx) > 12 || Math.abs(dy) > 12)) sw.lock = Math.abs(dx) > Math.abs(dy) * 1.4 ? 'h' : 'v';
  if (sw.lock !== 'h') return;
  sw.dx = swipeTarget(dx) ? dx : dx * .12;
  $app.style.transition = 'none'; $app.style.transform = `translateX(${sw.dx}px)`; $app.style.opacity = 1 - Math.min(Math.abs(sw.dx) / 700, .35);
}, { passive: true });
document.addEventListener('touchend', () => {
  if (!sw || sw.lock !== 'h') { sw = null; return; }
  const dx = sw.dx, v = Math.abs(dx) / Math.max(1, Date.now() - sw.t), go2 = swipeTarget(dx); sw = null;
  if (go2 && (Math.abs(dx) > 90 || (Math.abs(dx) > 35 && v > .45))) { $app.style.transition = ''; $app.style.transform = ''; $app.style.opacity = ''; go2(); }
  else { $app.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1),opacity .25s'; $app.style.transform = ''; $app.style.opacity = ''; }
});

/* ---------- feuilles modales ---------- */
function sheet(html, bind) {
  const ov = document.createElement('div'); ov.className = 'ov';
  ov.innerHTML = `<div class="sheet">${html}</div>`; document.body.appendChild(ov);
  let closed = false;
  const close = () => { if (closed) return; closed = true; ov.classList.add('out'); setTimeout(() => ov.remove(), 220); };
  ov.addEventListener('click', e => { if (e.target === ov) close(); });
  const sh = ov.querySelector('.sheet'); dragDown(sh, sh, close, ov);
  bind && bind(sh, close); return close;
}
function actions(title, items) {
  sheet(`${title ? `<h2>${esc(title)}</h2>` : ''}<div class="group">${items.map((it, i) => `<button class="li noic" data-i="${i}" style="${it.danger ? 'color:var(--ko)' : ''}">${it.icon ? `<span style="width:22px;height:22px;display:inline-flex;opacity:.8">${I(it.icon)}</span>` : ''}<span class="grow t" style="font-weight:600">${esc(it.label)}</span></button>`).join('')}</div><button class="btn w ghost" id="cx" style="margin-top:6px">Annuler</button>`, (el, close) => {
    el.querySelector('#cx').onclick = close;
    el.querySelectorAll('[data-i]').forEach(b => b.onclick = () => { close(); setTimeout(() => items[+b.dataset.i].fn(), 120); });
  });
}
function ask(title, { value = '', placeholder = '', ok = 'Valider' } = {}) {
  return new Promise(res => sheet(`<h2>${esc(title)}</h2><input type="text" id="sv" value="${esc(value)}" placeholder="${esc(placeholder)}"><div class="grid2" style="margin-top:14px"><button class="btn ghost" id="sc">Annuler</button><button class="btn p" id="so">${esc(ok)}</button></div>`, (el, close) => {
    const i = el.querySelector('#sv'); setTimeout(() => i.focus(), 80);
    i.onkeydown = e => { if (e.key === 'Enter') el.querySelector('#so').click(); };
    el.querySelector('#sc').onclick = () => { close(); res(null); };
    el.querySelector('#so').onclick = () => { close(); res(i.value.trim() || null); };
  }));
}
function confirmBox(text, ok = 'Confirmer', danger = true) {
  return new Promise(res => sheet(`<p style="font-size:17px;margin:8px 4px 18px">${esc(text)}</p><div class="grid2"><button class="btn ghost" id="sc">Annuler</button><button class="btn ${danger ? 'd' : 'p'}" id="so">${esc(ok)}</button></div>`, (el, close) => {
    el.querySelector('#sc').onclick = () => { close(); res(false); }; el.querySelector('#so').onclick = () => { close(); res(true); };
  }));
}
function pickFile(accept, multiple = false) {
  return new Promise(res => {
    document.querySelectorAll('input[data-pick]').forEach(x => x.remove());
    const i = document.createElement('input'); i.type = 'file'; i.dataset.pick = 1; if (accept) i.accept = accept; i.multiple = multiple;
    i.style.cssText = 'position:fixed;left:-1000px;top:0;opacity:0';
    let done = false; const fin = () => { if (done) return; done = true; const fs = [...(i.files || [])]; i.remove(); res(fs); };
    i.addEventListener('change', fin); i.addEventListener('input', fin);
    document.body.appendChild(i); i.click();
  });
}

/* ---------- lecteur de pages du cours (défilement vertical, page entière) ---------- */
async function openPages(coursId, start = 1) {
  const doc = await pdfDoc(coursId); if (!doc) return toast("Ajoute d'abord le PDF du cours");
  const c = S.cours.find(x => x.id === coursId), N = doc.numPages;
  const v1 = (await doc.getPage(1)).getViewport({ scale: 1 });
  const vw = document.createElement('div'); vw.className = 'viewer';
  vw.innerHTML = `<div class="vhead"><button class="ib" id="vx">${I(IC.x)}</button><div class="t"><div style="font-size:12px;color:var(--mute);font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c?.titre || '')}</div><span id="vp">Page ${start} / ${N}</span></div><button class="ib" id="vu">${I(IC.up)}</button><button class="ib" id="vd">${I(IC.down)}</button></div>
  <div class="vbody" id="vb">${Array.from({ length: N }, (_, i) => `<div class="pg ${i + 1 === start ? 'hl' : ''}" data-p="${i + 1}" style="aspect-ratio:${v1.width}/${v1.height}"><span class="ph">Page ${i + 1}…</span></div>`).join('')}</div>`;
  document.body.appendChild(vw); document.body.style.overflow = 'hidden';
  const body = vw.querySelector('#vb'), pgs = [...body.querySelectorAll('.pg')];
  const load = async el => { if (el.dataset.done) return; el.dataset.done = 1; const im = await pageImage(coursId, +el.dataset.p).catch(() => null); if (im) el.innerHTML = `<img src="${im.full}" alt="Page ${el.dataset.p}">`; };
  const io = new IntersectionObserver(es => es.forEach(e => e.isIntersecting && load(e.target)), { root: body, rootMargin: '900px 0px' });
  pgs.forEach(p => io.observe(p));
  const cur = () => { const mid = body.scrollTop + body.clientHeight / 3; let n = 1; for (const p of pgs) if (p.offsetTop <= mid) n = +p.dataset.p; return n; };
  body.addEventListener('scroll', () => { vw.querySelector('#vp').textContent = `Page ${cur()} / ${N}`; }, { passive: true });
  const goto = n => { const p = pgs[Math.min(N, Math.max(1, n)) - 1]; body.scrollTo({ top: p.offsetTop - 12, behavior: 'smooth' }); };
  vw.querySelector('#vu').onclick = () => goto(cur() - 1); vw.querySelector('#vd').onclick = () => goto(cur() + 1);
  const vclose = () => { io.disconnect(); vw.classList.add('out'); document.body.style.overflow = ''; setTimeout(() => vw.remove(), 220); };
  vw.querySelector('#vx').onclick = vclose; dragDown(vw, vw.querySelector('.vhead'), () => { io.disconnect(); document.body.style.overflow = ''; vw.remove(); });
  requestAnimationFrame(() => { body.scrollTop = pgs[start - 1].offsetTop - 12; });
}
function openImage(src, title) {
  const vw = document.createElement('div'); vw.className = 'viewer';
  vw.innerHTML = `<div class="vhead"><button class="ib" id="vx">${I(IC.x)}</button><div class="t">${esc(title || 'Illustration')}</div><span style="width:40px"></span></div><div class="vbody"><div class="pg"><img src="${esc(src)}"></div></div>`;
  document.body.appendChild(vw); document.body.style.overflow = 'hidden';
  vw.querySelector('#vx').onclick = () => { vw.classList.add('out'); document.body.style.overflow = ''; setTimeout(() => vw.remove(), 220); };
  dragDown(vw, vw.querySelector('.vhead'), () => { document.body.style.overflow = ''; vw.remove(); });
}

/* ---------- correction d'une question ---------- */
function correctionHTML(q, sel) {
  const ok = isRight(q, sel); const c = coursOf(q);
  return `<div class="verdict ${ok ? 'ok' : 'ko'}">${I(ok ? IC.check : IC.x, 3)}${ok ? 'Juste' : 'Faux'}</div>
  <div class="legend">Vert : bonne case cochée · Rouge : cochée à tort · Orange : à cocher</div>
  ${q.propositions.map((p, i) => { const s = sel.has(i); const cls = p.vrai && s ? 'c-ok' : !p.vrai && s ? 'c-ko' : p.vrai ? 'c-miss' : '';
    return `<div class="opt rv ${cls}" style="--i:${i + 1};box-shadow:none"><span class="l">${L(i)}</span><span><span class="vf" style="color:${p.vrai ? 'var(--ok)' : 'var(--ko)'}">${p.vrai ? 'VRAI' : 'FAUX'}</span>${esc(p.texte)}<span class="x">${esc(p.explication)}</span></span></div>`; }).join('')}
  ${q.explication ? `<div class="expl rv" style="--i:7"><b>À retenir.</b> ${esc(q.explication)}${q.page ? `<div class="small" style="margin-top:6px">« ${esc(c?.titre || '')} », page ${q.page}</div>` : ''}</div>` : ''}
  <div id="fig-${q.id}" class="rv" style="--i:8"></div>`;
}
async function fillFigure(q) {
  const box = document.getElementById('fig-' + q.id); if (!box) return;
  if (q.figure_page > 0) {
    const has = await getFile(q.coursId);
    if (!has) { box.innerHTML = `<p class="small">Une figure du cours (p. ${q.figure_page}) illustre cette correction : ajoute le PDF du cours pour l'afficher.</p>`; return; }
    box.innerHTML = '<div class="spin"></div>';
    const im = await pageImage(q.coursId, q.figure_page).catch(() => null);
    if (!document.body.contains(box)) return;
    if (im) {
      box.innerHTML = `<figure class="fig press"><img src="${im.crop || im.full}" alt="Figure page ${q.figure_page}"><figcaption>${I(IC.expand)}Figure du cours, page ${q.figure_page} · toucher pour ouvrir la page</figcaption></figure>`;
      box.querySelector('figure').onclick = () => openDoc(coursOf(q) || { id: q.coursId, pages: 1 }, q.figure_page);
    } else box.innerHTML = ''; return;
  }
  if (q.image_wikimedia) {
    const w = await wikimedia(q);
    if (w && document.body.contains(box)) { box.innerHTML = `<figure class="fig press"><img src="${esc(w.url)}" alt="${esc(q.image_wikimedia)}"><figcaption>${I(IC.expand)}Illustration Wikimedia Commons · toucher pour agrandir</figcaption></figure>`; box.querySelector('figure').onclick = () => openImage(w.url, w.title); }
  }
}

/* ---------- écrans ---------- */
const VIEWS = {};
const emptyArt = `<svg viewBox="0 0 84 84" fill="none"><rect x="14" y="8" width="56" height="68" rx="10" fill="var(--card)" stroke="var(--line)" stroke-width="2"/><rect x="24" y="22" width="9" height="9" rx="2.5" stroke="var(--acc)" stroke-width="2.5"/><rect x="24" y="38" width="9" height="9" rx="2.5" fill="var(--acc)"/><rect x="24" y="54" width="9" height="9" rx="2.5" stroke="var(--mute)" stroke-width="2.5" opacity=".5"/><rect x="38" y="24.5" width="22" height="4" rx="2" fill="var(--line)"/><rect x="38" y="40.5" width="18" height="4" rx="2" fill="var(--mute)" opacity=".6"/><rect x="38" y="56.5" width="20" height="4" rx="2" fill="var(--line)"/></svg>`;

VIEWS.home = () => {
  const g = statsOf(S.questions), nE = erreurs().length;
  const items = S.matieres.slice().sort((a, b) => a.nom.localeCompare(b.nom, 'fr')).map(m => {
    const cs = coursOfMat(m.id); const st = statsOf(S.questions.filter(q => cs.some(c => c.id === q.coursId)));
    return `<button class="li ${flashId === m.id ? 'flash' : ''}" data-a="${on(() => go('matiere', { id: m.id }))}"><span class="badge-ic" style="background:${colorOf(m.id)}">${esc(initials(m.nom))}</span><span class="grow"><span class="t">${esc(m.nom)}</span><span class="m">${cs.length} cours · ${st.total} QCM${st.seen ? ` · ${st.rate} %` : ''}</span>${st.seen ? `<span style="display:block;margin-top:7px">${bar(st.rate)}</span>` : ''}</span>${chev}</button>`;
  }).join('');
  return `<div class="top"><h1 style="margin:0">Révisions</h1><span class="sp"></span><button class="ib acc" data-a="${on(newMatiere)}" aria-label="Nouvelle matière">${I(IC.plus, 2.6)}</button></div>
  <div class="stagger">
  ${S.questions.length ? `<div class="hero"><div class="k"><div><div class="n">${g.total}</div><div class="l">QCM</div></div><div><div class="n">${g.seen ? g.rate + ' %' : '—'}</div><div class="l">réussite</div></div><div><div class="n">${nE}</div><div class="l">à revoir</div></div></div>
  ${nE ? `<button class="btn w" data-a="${on(() => startTrain(erreurs(), 'Toutes mes erreurs'))}">${I(IC.redo)}Revoir mes erreurs</button>` : ''}</div>` : ''}
  <h2>Matières</h2>
  ${items ? `<div class="group">${items}</div>` : `<div class="empty">${emptyArt}<div style="font-weight:600;color:var(--ink)">Aucune matière</div>Touche <b>+</b> pour créer ta première matière<br>(ex. « UE 15 – Pathologie MS II »).</div>`}
  </div>`;
};
async function newMatiere() { const n = await ask('Nouvelle matière', { placeholder: 'ex. UE 15 – Pathologie MS II', ok: 'Créer' }); if (n) { const m = { id: uid(), nom: n }; S.matieres.push(m); await put('matieres', m); flashId = m.id; render(); toast('Matière créée : touche-la pour l\'ouvrir'); } }
let flashId = null;

VIEWS.matiere = ({ id }) => {
  const m = S.matieres.find(x => x.id === id); if (!m) return VIEWS.home();
  const cs = coursOfMat(id), ann = S.annales.filter(a => a.matiereId === id || !a.matiereId);
  return `${top('Cours', `<button class="ib" data-a="${on(() => actions(m.nom, [
    { label: 'Renommer la matière', icon: IC.edit, fn: async () => { const n = await ask('Renommer la matière', { value: m.nom }); if (n) { m.nom = n; await put('matieres', m); render(); } } },
    { label: 'Supprimer la matière', icon: IC.trash, danger: true, fn: async () => { if (await confirmBox(`Supprimer « ${m.nom} », ses ${cs.length} cours et tous leurs QCM ?`, 'Supprimer')) { for (const c of cs) await removeCours(c.id); S.matieres = S.matieres.filter(x => x.id !== id); await del('matieres', id); back(); } } }]))}">${I(IC.more)}</button>
    <button class="ib acc" data-a="${on(() => addToMatiere(id))}" aria-label="Ajouter">${I(IC.plus, 2.6)}</button>`)}
  <h1>${esc(m.nom)}</h1><p class="sub">${cs.length} cours · ${ann.length} annale${ann.length > 1 ? 's' : ''}</p>
  <div class="stagger">
  <h2>Cours</h2>
  ${cs.length ? `<div class="group">${cs.map(c => { const st = statsOf(qOfCours(c.id)); return `<button class="li ${flashId === c.id ? 'flash' : ''}" data-a="${on(() => go('cours', { id: c.id }))}"><span class="badge-ic" style="background:${colorOf(m.id)}1f;color:${colorOf(m.id)}">${I(IC.file)}</span><span class="grow"><span class="t">${esc(c.titre)}</span><span class="m">${st.total} QCM${st.seen ? ` · ${st.rate} % · ${st.err} erreur${st.err > 1 ? 's' : ''}` : ''}${c.pages || c.fname ? '' : ' · sans document'}</span></span>${chev}</button>`; }).join('')}</div>` : `<div class="empty">${emptyArt}Touche <b>+</b> pour ajouter un cours (PDF).</div>`}
  <h2>Annales d'entraînement</h2>
  ${ann.length ? `<div class="group">${ann.map(a => `<div class="li"><span class="badge-ic" style="background:var(--card2);color:var(--mute)">${I(IC.clip)}</span><span class="grow"><span class="t">${esc(a.nom)}</span><span class="m">${a.matiereId ? 'Modèle de style pour les QCM' : 'Toutes les matières'}</span></span><button class="ib" style="box-shadow:none;background:var(--card2);color:var(--ko)" data-a="${on(async () => { if (await confirmBox(`Supprimer « ${a.nom} » ?`, 'Supprimer')) { S.annales = S.annales.filter(x => x.id !== a.id); await del('annales', a.id); render(); } })}">${I(IC.trash)}</button></div>`).join('')}</div>` : `<p class="small" style="margin:4px">Ajoute des annales avec <b>+</b> : l'IA s'en sert comme modèle pour que les QCM ressemblent à ceux de l'examen.</p>`}
  </div>`;
};
function addToMatiere(id) {
  sheet(`<h2>Ajouter</h2>
  <button class="choice" id="c1"><span class="badge-ic" style="background:var(--acc)">${I(IC.file)}</span><span class="grow"><span class="t">Un cours (PDF)</span><span class="m">Le PDF sert à générer les QCM et à afficher les figures</span></span>${chev}</button>
  <button class="choice" id="c2"><span class="badge-ic" style="background:#2f6fec">${I(IC.clip)}</span><span class="grow"><span class="t">Des annales (PDF)</span><span class="m">Modèles de questions pour coller au style de l'examen</span></span>${chev}</button>`, (el, close) => {
    el.querySelector('#c1').onclick = () => { close(); addCours(id); };
    el.querySelector('#c2').onclick = () => { close(); addAnnales(id); };
  });
}
async function addCours(matiereId) {
  const files = await pickFile('', true); if (!files.length) return;
  let last;
  for (const f of files) {
    const def = f.name.replace(/\.[a-z0-9]+$/i, '').replace(/^[0-9a-f]{8}-/i, '').replace(/[-_]+/g, ' ');
    const titre = files.length === 1 ? await ask('Titre du cours', { value: def, ok: 'Ajouter' }) : def;
    if (!titre) continue;
    const c = { id: uid(), matiereId, titre, createdAt: Date.now() };
    const msg = await attachFile(c, f); if (msg === null) continue;
    S.cours.push(c); await put('cours', c); last = c; flashId = c.id;
    toast(msg || 'Cours ajouté', msg ? 5000 : 2600);
  }
  if (last) render();
}
// enregistre le fichier d'un cours ; renvoie '' si tout va bien, un message sinon, null si échec total
async function attachFile(c, f) {
  let r; try { r = await readFile(f); } catch (e) { toast('Impossible de lire ce fichier'); return null; }
  let msg = '';
  c.kind = r.kind; c.fname = r.name; c.pages = 0;
  if (r.kind === 'pdf') {
    try { c.pages = (await openPdf(r.buf)).numPages; }
    catch (e) { msg = (e && e.name === 'PasswordException' ? 'PDF protégé par mot de passe' : 'Aperçu du PDF indisponible') + ' : le cours est ajouté, les QCM marchent, seules les figures ne s’afficheront pas.'; }
  } else if (r.kind === 'image') c.pages = 1;
  else msg = 'Document ajouté. Aperçu indisponible pour ce format (seul le PDF affiche les figures), mais tu peux créer les QCM.';
  try { await put('files', { k: c.id, buf: r.buf, kind: r.kind, type: r.type, name: r.name }); }
  catch (e) { toast('Fichier trop lourd pour être enregistré'); return null; }
  docCache.delete(c.id); [...pageCache.keys()].filter(k => k.startsWith(c.id)).forEach(k => pageCache.delete(k));
  return msg;
}
async function addAnnales(matiereId) {
  const files = await pickFile('', true); if (!files.length) return;
  let n = 0;
  for (const f of files) {
    let texte = '';
    try {
      const r = await readFile(f);
      if (r.kind === 'pdf') texte = (await pdfText(r, 40000)).text.replace(/\[Page \d+\]\n/g, '').trim();
      else if (/^text\//.test(r.type) || /\.(txt|md|csv)$/i.test(r.name)) texte = new TextDecoder().decode(new Uint8Array(r.buf)).slice(0, 40000);
    } catch (e) { texte = ''; }
    if (!texte) { toast(`« ${f.name} » : texte illisible. Ajoute les annales en PDF (non scanné) ou en .txt.`, 5000); continue; }
    const a = { id: uid(), nom: f.name.replace(/\.[a-z0-9]+$/i, '').replace(/^[0-9a-f]{8}-/i, ''), matiereId, texte }; S.annales.push(a); await put('annales', a); n++;
  }
  if (n) { toast(`${n} annale${n > 1 ? 's' : ''} ajoutée${n > 1 ? 's' : ''}`); render(); }
}
async function removeCours(id) {
  for (const q of qOfCours(id)) await del('questions', q.id);
  S.questions = S.questions.filter(q => q.coursId !== id); S.cours = S.cours.filter(c => c.id !== id);
  await del('cours', id); await del('files', id); docCache.delete(id);
}
async function replacePdf(c) {
  const f = (await pickFile(''))[0]; if (!f) return;
  const msg = await attachFile(c, f); if (msg === null) return;
  await put('cours', c); toast(msg || 'Document enregistré', msg ? 5000 : 2600); render();
}
// ouvrir le document d'un cours
function openDoc(c, page = 1) {
  if (c.kind === 'image') return pageImage(c.id, 1).then(im => im && openImage(im.full, c.titre));
  if (c.pages) return openPages(c.id, page);
  toast('Aperçu indisponible pour ce format');
}

VIEWS.cours = ({ id }) => {
  const c = S.cours.find(x => x.id === id); if (!c) return VIEWS.home();
  const qs = qOfCours(id), st = statsOf(qs), m = S.matieres.find(x => x.id === c.matiereId), nf = qs.filter(q => q.flag).length;
  return `${top(m?.nom || 'Retour', `<button class="ib" data-a="${on(() => actions(c.titre, [
    ...(c.pages ? [{ label: 'Ouvrir le PDF du cours', icon: IC.file, fn: () => openDoc(c, 1) }] : []),
    { label: c.pages || c.fname ? 'Remplacer le document' : 'Ajouter le document (PDF)', icon: IC.file, fn: () => replacePdf(c) },
    { label: 'Renommer le cours', icon: IC.edit, fn: async () => { const n = await ask('Renommer le cours', { value: c.titre }); if (n) { c.titre = n; await put('cours', c); render(); } } },
    { label: 'Supprimer le cours', icon: IC.trash, danger: true, fn: async () => { if (await confirmBox(`Supprimer ce cours et ses ${qs.length} QCM ?`, 'Supprimer')) { await removeCours(id); back(); } } }]))}">${I(IC.more)}</button>
    <button class="ib acc" data-a="${on(() => addQcmSheet(c))}" aria-label="Ajouter des QCM">${I(IC.plus, 2.6)}</button>`)}
  <h1>${esc(c.titre)}</h1><p class="sub">${c.kind === 'image' ? 'Image' : c.pages ? `PDF · ${c.pages} pages` : c.fname ? 'Document joint' : 'Pas de document'} · ${qs.length} QCM</p>
  <div class="stagger">
  ${qs.length ? `<div class="card statrow">${ring(st.rate, 70, 8)}<div class="grow"><div style="font-weight:700">${st.seen ? 'Réussite actuelle' : 'Pas encore travaillé'}</div><div class="small">${st.seen}/${st.total} questions vues · ${st.err} erreur${st.err > 1 ? 's' : ''}</div></div></div>
  <button class="btn p w" data-a="${on(() => startTrain(qs, c.titre))}">S'entraîner · ${qs.length} QCM</button>` :
  `<div class="empty">${emptyArt}<div style="font-weight:600;color:var(--ink)">Aucun QCM pour ce cours</div>Touche <b>+</b> pour en ajouter.</div><button class="btn p w" data-a="${on(() => addQcmSheet(c))}">${I(IC.plus, 2.4)}Ajouter des QCM</button>`}
  ${qs.length ? `<div class="group" style="margin-top:14px">
  ${st.err ? `<button class="li" data-a="${on(() => startTrain(qs.filter(q => q.stats?.last === false), 'Erreurs – ' + c.titre))}"><span class="badge-ic" style="background:var(--kobg);color:var(--ko)">${I(IC.redo)}</span><span class="grow"><span class="t">Refaire mes erreurs</span><span class="m">${st.err} question${st.err > 1 ? 's' : ''} ratée${st.err > 1 ? 's' : ''}</span></span>${chev}</button>` : ''}
  <button class="li" data-a="${on(() => go('questions', { id }))}"><span class="badge-ic" style="background:var(--card2);color:var(--mute)">${I(IC.list)}</span><span class="grow"><span class="t">Toutes les questions</span><span class="m">${nf ? nf + ' signalée' + (nf > 1 ? 's' : '') + ' · ' : ''}corrections, modifier, supprimer</span></span>${chev}</button>
  ${c.pages ? `<button class="li" data-a="${on(() => openDoc(c, 1))}"><span class="badge-ic" style="background:var(--card2);color:var(--mute)">${I(IC.file)}</span><span class="grow"><span class="t">Lire le cours</span><span class="m">${c.kind === 'image' ? 'Image' : c.pages + ' pages'}</span></span>${chev}</button>` : ''}
  </div>` : ''}${!qs.length && c.pages ? `<div class="group" style="margin-top:14px"><button class="li" data-a="${on(() => openDoc(c, 1))}"><span class="badge-ic" style="background:var(--card2);color:var(--mute)">${I(IC.file)}</span><span class="grow"><span class="t">Lire le cours</span><span class="m">${c.kind === 'image' ? 'Image' : c.pages + ' pages'}</span></span>${chev}</button></div>` : ''}</div>`;
};
function addQcmSheet(c) { copySheet(c); }

/* --- copier-coller avec n'importe quelle IA --- */
function copySheet(c) {
  sheet(`<h2>Copier-coller avec une IA</h2>
  <div class="group"><div class="li noic"><span class="badge-ic" style="background:var(--acc);width:28px;height:28px;font-size:13px;border-radius:8px">1</span><span class="grow"><span class="t">Copie le prompt</span></span></div>
  <div class="li noic"><span class="badge-ic" style="background:var(--acc);width:28px;height:28px;font-size:13px;border-radius:8px">2</span><span class="grow"><span class="t">Colle-le dans ton IA et joins le PDF du cours</span><span class="m">ChatGPT, Claude, Gemini…</span></span></div>
  <div class="li noic"><span class="badge-ic" style="background:var(--acc);width:28px;height:28px;font-size:13px;border-radius:8px">3</span><span class="grow"><span class="t">Copie toute sa réponse et colle-la ici</span></span></div></div>
  <div class="row" style="margin-top:6px"><label class="f grow" style="margin:0 4px">Nombre de QCM</label><select id="cn" style="width:110px"><option>10</option><option selected>15</option><option>20</option><option>30</option></select></div>
  <label class="chk" style="padding:12px 4px"><input type="checkbox" id="ct"><span class="small">Mettre le texte du cours dans le prompt (si ton IA ne prend pas les PDF)</span></label>
  <button class="btn p w" id="cc">${I(IC.clip)}Copier le prompt</button>
  <label class="f">Réponse de l'IA</label><textarea id="cr" placeholder='{"questions":[ … ]}'></textarea>
  <div id="cm"></div>
  <div class="grid2" style="margin-top:12px"><button class="btn ghost" id="cx">Fermer</button><button class="btn p" id="ci">Importer</button></div>`, (el, close) => {
    el.querySelector('#cx').onclick = close;
    el.querySelector('#cc').onclick = async () => {
      const b = el.querySelector('#cc'); b.disabled = true; b.textContent = 'Préparation…';
      let text = '';
      if (el.querySelector('#ct').checked) { const f = await getFile(c.id); if (f && f.kind === 'pdf') { try { text = (await pdfText(f, 120000)).text; } catch { toast('Texte du PDF illisible : joins plutôt le fichier à ton IA'); } } else toast('Le texte ne peut être extrait que d’un PDF : joins le fichier à ton IA'); }
      const p = buildPrompt(c, +el.querySelector('#cn').value, { copy: true, courseText: text });
      try { await navigator.clipboard.writeText(p); b.innerHTML = `${I(IC.check, 3)}Prompt copié`; }
      catch { el.querySelector('#cr').value = p; b.textContent = 'Copie bloquée : prompt placé dans la zone ci-dessous'; }
      b.disabled = false;
    };
    el.querySelector('#ci').onclick = () => {
      const box = el.querySelector('#cm');
      try { const r = addQuestions(c.id, parseAI(el.querySelector('#cr').value)); box.innerHTML = `<div class="verdict ok">${I(IC.check, 3)}${r.added} QCM ajoutés${r.skipped ? ` · ${r.skipped} ignoré(s)` : ''}</div>`; el.querySelector('#cr').value = ''; render(); }
      catch (e) { box.innerHTML = `<div class="verdict ko" style="font-size:15px;font-weight:500">${esc(e.message)}</div>`; }
    };
  });
}

/* --- liste et édition des questions --- */
VIEWS.questions = ({ id, open }) => {
  const c = S.cours.find(x => x.id === id); const qs = qOfCours(id).sort((a, b) => (b.flag | 0) - (a.flag | 0) || a.createdAt - b.createdAt);
  return `${top(c?.titre || 'Retour')}<h1>Questions</h1><p class="sub">${qs.length} QCM · touche une question pour voir sa correction</p>
  ${qs.map((q, n) => `<div class="card" style="padding:0;overflow:hidden"><button class="li noic" data-a="${on(() => { view.open = view.open === q.id ? null : q.id; render(); })}"><span class="grow"><b style="color:var(--mute)">${n + 1}.</b> ${q.flag ? `<span style="color:var(--miss)">⚑</span> ` : ''}${esc(q.enonce)}</span>${q.stats ? `<span class="pill ${q.stats.last ? 'ok' : 'ko'}">${q.stats.ok}/${q.stats.n}</span>` : ''}</button>
   ${open === q.id ? `<div style="padding:0 14px 14px">${correctionHTML(q, new Set(q.propositions.map((p, i) => p.vrai ? i : -1)))}
   <div class="grid2"><button class="btn s ghost" data-a="${on(() => editQ(q))}">${I(IC.edit)}Modifier</button><button class="btn s ghost" data-a="${on(() => { q.flag = !q.flag; put('questions', q); render(); })}">${I(IC.flag)}${q.flag ? 'Retirer' : 'Signaler'}</button></div>
   <button class="btn s d w ghost" style="margin-top:8px" data-a="${on(async () => { if (await confirmBox('Supprimer cette question ?', 'Supprimer')) { S.questions = S.questions.filter(x => x.id !== q.id); await del('questions', q.id); render(); } })}">${I(IC.trash)}Supprimer</button></div>` : ''}</div>`).join('') || `<div class="empty">${emptyArt}Aucune question.</div>`}`;
};
VIEWS.questions.after = v => { const q = S.questions.find(x => x.id === v.open); if (q) fillFigure(q); };
function editQ(q) {
  const ta = 'font-family:inherit;font-size:16px;min-height:64px';
  sheet(`<h2>Modifier la question</h2><label class="f">Énoncé</label><textarea id="e0" style="${ta}">${esc(q.enonce)}</textarea>
  ${q.propositions.map((p, i) => `<div class="card"><label class="chk" style="padding:0 0 10px"><input type="checkbox" id="v${i}" ${p.vrai ? 'checked' : ''}><b>${L(i)}</b><span class="small">vraie</span></label><textarea id="t${i}" style="${ta}">${esc(p.texte)}</textarea><label class="f">Explication</label><textarea id="x${i}" style="${ta}">${esc(p.explication)}</textarea></div>`).join('')}
  <label class="f">À retenir</label><textarea id="eg" style="${ta}">${esc(q.explication)}</textarea>
  <div class="grid2"><div><label class="f">Page</label><input type="number" id="ep" value="${q.page || 0}"></div><div><label class="f">Page figure (0 = aucune)</label><input type="number" id="ef" value="${q.figure_page || 0}"></div></div>
  <div class="grid2" style="margin-top:14px"><button class="btn ghost" id="ec">Annuler</button><button class="btn p" id="es">Enregistrer</button></div>`, (el, close) => {
    el.querySelector('#ec').onclick = close;
    el.querySelector('#es').onclick = () => {
      const props = q.propositions.map((p, i) => ({ texte: el.querySelector('#t' + i).value.trim(), vrai: el.querySelector('#v' + i).checked, explication: el.querySelector('#x' + i).value.trim() }));
      if (!props.some(p => p.vrai)) return toast('Il faut au moins une proposition vraie');
      Object.assign(q, { enonce: el.querySelector('#e0').value.trim(), propositions: props, explication: el.querySelector('#eg').value.trim(), page: +el.querySelector('#ep').value || 0, figure_page: +el.querySelector('#ef').value || 0, flag: false });
      put('questions', q); close(); toast('Question enregistrée'); render();
    };
  });
}

/* --- entraînement (correction après chaque question) --- */
let ses = null;
function startTrain(qs, title) {
  if (!qs.length) return toast('Aucune question');
  const order = [...shuffle(qs.filter(q => !q.stats)), ...shuffle(qs.filter(q => q.stats && !q.stats.last)), ...shuffle(qs.filter(q => q.stats?.last))];
  ses = { mode: 'train', title, ids: order.map(q => q.id), i: 0, sel: new Set(), done: false, score: 0, wrong: [] };
  go('quiz', {}, view.name !== 'quiz');
}
function nextQ() { ses.i++; ses.sel = new Set(); ses.done = false; anim = 'v-push'; render(); scrollTo(0, 0); }
VIEWS.quiz = () => {
  const q = S.questions.find(x => x.id === ses.ids[ses.i]);
  if (!q || ses.i >= ses.ids.length) {
    const p = pct(ses.score, ses.ids.length);
    return `<div class="stagger" style="padding-top:30px;text-align:center"><div style="display:flex;justify-content:center">${ring(p, 150, 13, p >= 70 ? 'var(--ok)' : p >= 40 ? 'var(--miss)' : 'var(--ko)')}</div>
    <h1 style="margin-top:18px">${p >= 80 ? 'Excellent !' : p >= 50 ? 'Pas mal !' : 'On continue !'}</h1><p class="sub">${ses.score} / ${ses.ids.length} justes · ${esc(ses.title)}</p></div>
    <div class="actionbar">${ses.wrong.length ? `<button class="btn ghost" data-a="${on(back)}">Terminer</button><button class="btn p" data-a="${on(() => startTrain(ses.wrong.map(id => S.questions.find(q => q.id === id)).filter(Boolean), 'Ratées – ' + ses.title))}">${I(IC.redo)}Refaire les ${ses.wrong.length} ratée${ses.wrong.length > 1 ? 's' : ''}</button>` : `<button class="btn p" data-a="${on(back)}">Terminer</button>`}</div>`;
  }
  const c = coursOf(q);
  return `<div class="qtop"><button class="ib" data-a="${on(async () => { if (ses.i === 0 && !ses.done || await confirmBox('Quitter la séance ?', 'Quitter')) back(); })}">${I(IC.x)}</button><div class="prog"><i style="width:${pct(ses.i + (ses.done ? 1 : 0), ses.ids.length)}%"></i></div><span class="qnum">${ses.i + 1}/${ses.ids.length}</span></div>
  <div class="ctx">${esc(matOf(q)?.nom || '')} · ${esc(c?.titre || '')}</div>
  <div class="enonce">${esc(q.enonce)}</div>
  ${ses.done ? correctionHTML(q, ses.sel) : q.propositions.map((p, i) => `<button class="opt ${ses.sel.has(i) ? 'sel' : ''}" data-a="${on(el => { ses.sel.has(i) ? ses.sel.delete(i) : ses.sel.add(i); el.classList.toggle('sel'); document.getElementById('vb').disabled = !ses.sel.size; })}"><span class="l">${L(i)}</span><span>${esc(p.texte)}</span></button>`).join('')}
  <div class="actionbar">${ses.done
    ? `<button class="btn ghost" aria-label="Signaler" data-a="${on(el => { q.flag = true; put('questions', q); el.style.color = 'var(--miss)'; toast('Question signalée : à corriger dans la liste du cours'); })}">${I(IC.flag)}</button><button class="btn p" data-a="${on(nextQ)}">${ses.i + 1 < ses.ids.length ? 'Question suivante' : 'Voir le résultat'}</button>`
    : `<button class="btn p" id="vb" ${ses.sel.size ? '' : 'disabled'} data-a="${on(() => { ses.done = true; const ok = isRight(q, ses.sel); record(q, ok); if (ok) ses.score++; else ses.wrong.push(q.id); navigator.vibrate?.(ok ? 12 : [10, 40, 10]); render(); })}">Valider</button>`}</div>`;
};
VIEWS.quiz.after = () => { if (ses?.done) fillFigure(S.questions.find(x => x.id === ses.ids[ses.i])); };

/* --- mes erreurs --- */
VIEWS.erreurs = () => {
  const er = erreurs();
  const groups = S.matieres.map(m => ({ m, qs: er.filter(q => matOf(q)?.id === m.id) })).filter(g => g.qs.length);
  return `<div class="top"><h1 style="margin:0">Mes erreurs</h1></div><p class="sub">Les questions ratées à leur dernier passage. Une question réussie sort de la liste.</p>
  <div class="stagger">${er.length ? `<button class="btn p w" data-a="${on(() => startTrain(er, 'Toutes mes erreurs'))}">${I(IC.redo)}Tout revoir · ${er.length} question${er.length > 1 ? 's' : ''}</button>
  <h2>Par matière</h2><div class="group">${groups.map(g => `<button class="li" data-a="${on(() => startTrain(g.qs, 'Erreurs – ' + g.m.nom))}"><span class="badge-ic" style="background:${colorOf(g.m.id)}">${esc(initials(g.m.nom))}</span><span class="grow"><span class="t">${esc(g.m.nom)}</span><span class="m">${g.qs.length} question${g.qs.length > 1 ? 's' : ''} à revoir</span></span>${chev}</button>`).join('')}</div>` : `<div class="empty">${emptyArt}<div style="font-weight:600;color:var(--ink)">Aucune erreur en attente</div>Les questions ratées apparaîtront ici.</div>`}</div>`;
};

/* --- examen blanc --- */
VIEWS.examSetup = () => {
  const ms = S.matieres.filter(m => S.questions.some(q => matOf(q)?.id === m.id));
  const st = view.sel || (view.sel = new Set(ms.map(m => m.id)));
  const pool = S.questions.filter(q => st.has(matOf(q)?.id));
  return `<div class="top"><h1 style="margin:0">Examen blanc</h1></div><p class="sub">Questions tirées au hasard dans les matières choisies, correction à la fin, barème tout ou rien.</p>
  <div class="stagger">${ms.length ? `<h2>Matières</h2><div class="group">${ms.map(m => { const n = S.questions.filter(q => matOf(q)?.id === m.id).length; return `<label class="chk"><input type="checkbox" ${st.has(m.id) ? 'checked' : ''} data-a="${on(() => { st.has(m.id) ? st.delete(m.id) : st.add(m.id); render(); })}"><span class="badge-ic" style="background:${colorOf(m.id)};width:30px;height:30px;font-size:11px;border-radius:8px">${esc(initials(m.nom))}</span><span class="grow" style="font-weight:600">${esc(m.nom)}</span><span class="small">${n} QCM</span></label>`; }).join('')}</div>
  <div class="grid2"><div><label class="f">Questions</label><select id="xn">${[10, 20, 30, 40, 60].filter(n => n < pool.length).map(n => `<option ${n === 20 ? 'selected' : ''}>${n}</option>`).join('')}<option value="${pool.length}" ${pool.length <= 20 ? 'selected' : ''}>Toutes (${pool.length})</option></select></div>
  <div><label class="f">Chrono (min, 0 = sans)</label><input type="number" id="xt" value="${Math.min(60, Math.round(Math.min(20, pool.length) * 1.5))}" min="0"></div></div>
  <button class="btn p w" style="margin-top:18px" ${pool.length ? '' : 'disabled'} data-a="${on(() => {
    const n = +document.getElementById('xn').value, t = +document.getElementById('xt').value || 0;
    ses = { mode: 'exam', ids: shuffle(pool).slice(0, n).map(q => q.id), i: 0, ans: {}, end: t ? Date.now() + t * 60000 : 0 };
    go('exam');
  })}">Commencer l'examen</button>` : `<div class="empty">${emptyArt}Ajoute des QCM dans tes cours pour lancer un examen.</div>`}</div>`;
};
function examGo(k) { const d = k > ses.i ? 'v-push' : 'v-back'; ses.i = k; anim = d; render(); scrollTo(0, 0); }
VIEWS.exam = () => {
  const q = S.questions.find(x => x.id === ses.ids[ses.i]); const sel = ses.ans[q.id] || (ses.ans[q.id] = new Set());
  const answered = () => ses.ids.filter(id => ses.ans[id]?.size).length;
  const last = ses.i === ses.ids.length - 1;
  return `<div class="qtop"><button class="ib" data-a="${on(async () => { if (await confirmBox("Abandonner l'examen ? Rien ne sera enregistré.", 'Abandonner')) back(); })}">${I(IC.x)}</button><div class="prog"><i id="pp" style="width:${pct(answered(), ses.ids.length)}%"></i></div>${ses.end ? '<span class="timer" id="tm"></span>' : `<span class="qnum">${ses.i + 1}/${ses.ids.length}</span>`}</div>
  <div class="ctx">Question ${ses.i + 1} sur ${ses.ids.length} · ${esc(matOf(q)?.nom || '')}</div><div class="enonce">${esc(q.enonce)}</div>
  ${q.propositions.map((p, i) => `<button class="opt ${sel.has(i) ? 'sel' : ''}" data-a="${on(el => { sel.has(i) ? sel.delete(i) : sel.add(i); el.classList.toggle('sel'); document.querySelector('.dots .cur')?.classList.toggle('a', sel.size > 0); document.getElementById('pp').style.width = pct(answered(), ses.ids.length) + '%'; })}"><span class="l">${L(i)}</span><span>${esc(p.texte)}</span></button>`).join('')}
  <div class="dots">${ses.ids.map((id, k) => `<button class="${ses.ans[id]?.size ? 'a' : ''} ${k === ses.i ? 'cur' : ''}" data-a="${on(() => examGo(k))}">${k + 1}</button>`).join('')}</div>
  <button class="btn w ghost" data-a="${on(finishExam)}">Terminer l'examen</button>
  <div class="actionbar"><button class="btn ghost" ${ses.i ? '' : 'disabled'} data-a="${on(() => examGo(ses.i - 1))}">${I(IC.back, 2.4)}</button>
  ${last ? `<button class="btn p" data-a="${on(finishExam)}">Terminer</button>` : `<button class="btn p" data-a="${on(() => examGo(ses.i + 1))}">Suivante</button>`}</div>`;
};
VIEWS.exam.after = () => {
  if (!ses.end) return; const el = document.getElementById('tm');
  const t = () => { const s = Math.max(0, Math.round((ses.end - Date.now()) / 1000)); if (el) el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; if (!s) { clearInterval(timerId); finishExam(null, null, true); } };
  t(); timerId = setInterval(t, 1000);
};
async function finishExam(_, __, forced) {
  const left = ses.ids.filter(id => !ses.ans[id]?.size).length;
  if (!forced && left && !(await confirmBox(`${left} question${left > 1 ? 's' : ''} sans réponse (compteront fausses). Terminer quand même ?`, 'Terminer', false))) return;
  ses.res = ses.ids.map(id => { const q = S.questions.find(x => x.id === id); const sel = ses.ans[id] || new Set(); const ok = isRight(q, sel); record(q, ok); return { id, ok }; });
  if (forced) toast('Temps écoulé');
  view = { name: 'examResult' }; anim = 'v-fade'; render(); scrollTo(0, 0);
}
VIEWS.examResult = ({ open }) => {
  const r = ses.res, ok = r.filter(x => x.ok).length, p = pct(ok, r.length);
  const byM = {}; for (const x of r) { const m = matOf(S.questions.find(q => q.id === x.id)); const k = m?.nom || '?'; (byM[k] = byM[k] || [0, 0])[1]++; if (x.ok) byM[k][0]++; }
  return `<div class="top"><h1 style="margin:0">Résultat</h1></div>
  <div class="stagger"><div class="card statrow">${ring(p, 96, 10, p >= 70 ? 'var(--ok)' : p >= 40 ? 'var(--miss)' : 'var(--ko)')}<div><div class="big">${(20 * ok / r.length).toFixed(1)}<span style="font-size:16px;color:var(--mute)"> / 20</span></div><div class="small" style="margin-top:6px">${ok} juste${ok > 1 ? 's' : ''} sur ${r.length}</div></div></div>
  <div class="group">${Object.entries(byM).map(([k, [a, b]]) => `<div class="li noic"><span class="grow"><span class="t">${esc(k)}</span><span style="display:block;margin-top:7px">${bar(pct(a, b))}</span></span><b>${a}/${b}</b></div>`).join('')}</div>
  <h2>Correction</h2>${r.map((x, k) => { const q = S.questions.find(y => y.id === x.id); return `<div class="card" style="padding:0;overflow:hidden"><button class="li noic" data-a="${on(() => { view.open = view.open === q.id ? null : q.id; render(); })}"><span class="pill ${x.ok ? 'ok' : 'ko'}">${x.ok ? '✓' : '✗'}</span><span class="grow"><b style="color:var(--mute)">${k + 1}.</b> ${esc(q.enonce)}</span></button>${open === q.id ? `<div style="padding:0 14px 14px">${correctionHTML(q, ses.ans[q.id] || new Set())}</div>` : ''}</div>`; }).join('')}
  <button class="btn p w" style="margin-top:12px" data-a="${on(() => tab('examSetup'))}">Nouvel examen</button></div>`;
};
VIEWS.examResult.after = v => { const q = S.questions.find(x => x.id === v.open); if (q) fillFigure(q); };

/* --- statistiques --- */
VIEWS.stats = ({ open }) => {
  const g = statsOf(S.questions);
  return `<div class="top"><h1 style="margin:0">Statistiques</h1></div><p class="sub">Réussite = questions réussies à leur dernier passage, parmi celles déjà vues.</p>
  <div class="stagger"><div class="card statrow">${ring(g.rate, 92, 10)}<div class="grow"><div class="big">${g.seen}<span style="font-size:16px;color:var(--mute)"> / ${g.total}</span></div><div class="small" style="margin-top:6px">QCM déjà travaillés · ${g.err} à revoir</div></div></div>
  <h2>Par matière</h2>
  ${S.matieres.map(m => { const cs = coursOfMat(m.id); const st = statsOf(S.questions.filter(q => cs.some(c => c.id === q.coursId)));
    return `<div class="card" style="padding:0;overflow:hidden"><button class="li" data-a="${on(() => { view.open = view.open === m.id ? null : m.id; render(); })}"><span class="badge-ic" style="background:${colorOf(m.id)}">${esc(initials(m.nom))}</span><span class="grow"><span class="t">${esc(m.nom)}</span><span class="m">${st.seen}/${st.total} vues · ${st.err} erreur${st.err > 1 ? 's' : ''} · couverture ${pct(st.seen, st.total)} %</span><span style="display:block;margin-top:7px">${bar(st.rate)}</span></span><b>${st.seen ? st.rate + '%' : '—'}</b></button>
    ${open === m.id ? cs.map(c => { const s = statsOf(qOfCours(c.id)); return `<div class="li noic" style="padding-left:68px"><span class="grow"><span class="t" style="font-weight:500">${esc(c.titre)}</span><span class="m">${s.seen}/${s.total} vues · ${s.err} erreur${s.err > 1 ? 's' : ''}</span><span style="display:block;margin-top:6px">${bar(s.rate)}</span></span><b>${s.seen ? s.rate + '%' : '—'}</b></div>`; }).join('') : ''}</div>`; }).join('') || `<div class="empty">${emptyArt}Pas encore de données.</div>`}</div>`;
};

/* --- réglages --- */
VIEWS.settings = () => `<div class="top"><h1 style="margin:0">Réglages</h1></div>
  <div class="stagger">
  <h2>Sauvegarde</h2>
  <div class="card"><p class="small" style="margin:0 0 12px">Tout est stocké sur ce téléphone. Fais une sauvegarde de temps en temps (Fichiers / iCloud) pour ne rien perdre.</p>
  <div class="grid2"><button class="btn ghost" data-a="${on(() => exportAll(true))}">Exporter</button><button class="btn ghost" data-a="${on(importAll)}">Restaurer</button></div>
  <button class="btn s w ghost" style="margin-top:8px" data-a="${on(() => exportAll(false))}">Exporter seulement les QCM (léger)</button></div>
  <h2>Exemple</h2>
  <div class="group"><button class="li" data-a="${on(loadDemo)}"><span class="badge-ic" style="background:var(--card2);color:var(--mute)">${I(IC.spark)}</span><span class="grow"><span class="t">Charger 12 QCM d'exemple</span><span class="m">UE 15 – Luxation congénitale de hanche</span></span>${chev}</button></div>
  <p class="small" style="text-align:center;margin-top:26px">Révisions Kiné · ${S.questions.length} QCM · ${S.cours.length} cours</p></div>`;

async function exportAll(withPdf) {
  toast('Préparation de la sauvegarde…');
  const out = { app: 'revisions-kine', v: 1, date: new Date().toISOString(), matieres: S.matieres, cours: S.cours, questions: S.questions, annales: S.annales, pdfs: {} };
  out.fileMeta = {};
  if (withPdf) for (const c of S.cours) { const f = await getFile(c.id); if (f) { out.pdfs[c.id] = await blobToB64(fileBlob(f)); out.fileMeta[c.id] = { kind: f.kind, type: f.type, name: f.name }; } }
  const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
  const name = `revisions-kine-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  sheet(`<h2>Sauvegarde prête</h2><p class="small" style="margin:0 2px 14px">${esc(name)} · ${(blob.size / 1e6).toFixed(1)} Mo. Choisis « Enregistrer dans Fichiers » (iCloud Drive) pour la garder.</p><button class="btn p w" id="xs">Enregistrer le fichier</button>`, (el, close) => {
    el.querySelector('#xs').onclick = async () => {
      if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); close(); return; } catch (e) { if (e.name === 'AbortError') return; } }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000); close();
    };
  });
}
async function importAll() {
  const f = (await pickFile('application/json,.json'))[0]; if (!f) return;
  let d; try { d = JSON.parse(await f.text()); if (d.app !== 'revisions-kine') throw 0; } catch { return toast('Fichier de sauvegarde non reconnu'); }
  if (!(await confirmBox(`Remplacer toutes les données par cette sauvegarde (${d.questions.length} QCM) ?`, 'Restaurer'))) return;
  for (const s of ['matieres', 'cours', 'questions', 'annales']) { await tx(s, 'readwrite', st => st.clear()); await putMany(s, d[s] || []); S[s] = d[s] || []; }
  for (const [k, b] of Object.entries(d.pdfs || {})) { const m = (d.fileMeta || {})[k] || { kind: 'pdf', type: 'application/pdf', name: '' }; await put('files', { k, buf: b64ToBuf(b), ...m }); }
  docCache.clear(); pageCache.clear(); toast('Sauvegarde restaurée'); tab('home');
}
async function loadDemo() {
  let m = S.matieres.find(x => /UE ?15/i.test(x.nom));
  if (!m) { m = { id: uid(), nom: 'UE 15 – Pathologie MS II' }; S.matieres.push(m); await put('matieres', m); }
  let c = S.cours.find(x => x.matiereId === m.id && /hanche/i.test(x.titre));
  if (!c) { c = { id: uid(), matiereId: m.id, titre: 'Luxation congénitale de hanche', createdAt: Date.now() }; S.cours.push(c); await put('cours', c); }
  const d = await (await fetch('demo/exemple-lch.json')).json(); const r = addQuestions(c.id, d.questions);
  toast(`${r.added} QCM d'exemple ajoutés`); hist = [{ name: 'home' }, { name: 'matiere', id: m.id }]; go('cours', { id: c.id }, false);
}

/* ---------- démarrage ---------- */
(async () => {
  try {
    db = await openDB();
    [S.matieres, S.cours, S.questions, S.annales] = await Promise.all(['matieres', 'cours', 'questions', 'annales'].map(dbAll));
    const st = await dbGet('kv', 'settings'); if (st) S.set = Object.assign(S.set, st.v);
    navigator.storage?.persist?.().catch(() => {});
  } catch (e) { $app.innerHTML = `<div class="empty">Stockage indisponible sur ce navigateur (${esc(e.message || e)}).</div>`; return; }
  anim = 'v-fade'; render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
