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
function toast(msg, ms = 2600) { const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t); setTimeout(() => t.remove(), ms); }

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
let pdfjs;
async function PDF() { if (!pdfjs) { pdfjs = await import('./vendor/pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href; } return pdfjs; }
const docCache = new Map(), pageCache = new Map();
async function pdfDoc(coursId) {
  if (docCache.has(coursId)) return docCache.get(coursId);
  const f = await dbGet('files', coursId); if (!f) return null;
  const p = (await PDF()).getDocument({ data: new Uint8Array(await f.blob.arrayBuffer()) }).promise;
  docCache.set(coursId, p); return p;
}
async function pageImage(coursId, n) {
  const key = coursId + ':' + n; if (pageCache.has(key)) return pageCache.get(key);
  const doc = await pdfDoc(coursId); if (!doc || n < 1 || n > doc.numPages) return null;
  const page = await doc.getPage(n); const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: Math.min(2.2, 1300 / v1.width) });
  const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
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
async function pdfText(blob, maxChars = 200000) {
  const doc = await (await PDF()).getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  let out = '';
  for (let i = 1; i <= doc.numPages && out.length < maxChars; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    out += `\n[Page ${i}]\n` + tc.items.map(it => it.str + (it.hasEOL ? '\n' : ' ')).join('').replace(/[ \t]+/g, ' ');
  }
  return { text: out.slice(0, maxChars), pages: doc.numPages };
}
const blobToB64 = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(b); });
const b64ToBlob = (b, type) => new Blob([Uint8Array.from(atob(b), c => c.charCodeAt(0))], { type });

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
- Une ou plusieurs propositions vraies (au moins 1, idéalement 2 à 4 ; varier le nombre d'une question à l'autre). Barème tout ou rien.
- Les fausses propositions doivent être plausibles, à la manière des annales : inversion (abduction/adduction, interne/externe, haut/bas), chiffre ou âge modifié, mauvais nom de manœuvre, de signe ou de classification, généralisation abusive (« toujours », « obligatoirement », « uniquement »).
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

/* ---------- Gemini ---------- */
// message clair quand l'API n'est pas activée sur le projet Google de la clé
function gErr(status, j) {
  const m = j?.error?.message || 'erreur';
  if (/has not been used in project|is disabled|SERVICE_DISABLED/i.test(m)) {
    const link = (m.match(/https:\/\/console\.developers\.google\.com\S+/) || [''])[0].replace(/[.,]$/, '');
    return new Error("L'API Gemini n'est pas activée pour cette clé. Ouvre ce lien, clique sur « Activer », attends 2-3 minutes puis réessaie : " + link + " — ou crée plutôt ta clé directement sur aistudio.google.com/apikey (« Create API key in new project »).");
  }
  return new Error(`${status} — ${m}`);
}
const GURL = 'https://generativelanguage.googleapis.com/v1beta/';
async function listModels(key) {
  const r = await fetch(GURL + 'models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  const j = await r.json(); if (!r.ok) throw gErr(r.status, j);
  const ver = n => (n.match(/gemini-(\d+(?:\.\d+)?)/) || [0, 0])[1] * 1;
  return (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace('models/', ''))
    .filter(n => /^gemini-.*flash/.test(n) && !/(image|tts|live|audio|embed|thinking-exp|robotics|computer)/.test(n))
    .sort((a, b) => (ver(b) - ver(a)) || (a.includes('lite') - b.includes('lite')) || (a.includes('preview') - b.includes('preview')) || a.length - b.length);
}
const SCHEMA = { type: 'OBJECT', properties: { questions: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
  enonce: { type: 'STRING' }, propositions: { type: 'ARRAY', items: { type: 'OBJECT', properties: { texte: { type: 'STRING' }, vrai: { type: 'BOOLEAN' }, explication: { type: 'STRING' } }, required: ['texte', 'vrai', 'explication'] } },
  explication: { type: 'STRING' }, page: { type: 'INTEGER' }, figure_page: { type: 'INTEGER' }, image_wikimedia: { type: 'STRING' } },
  required: ['enonce', 'propositions', 'explication', 'page', 'figure_page', 'image_wikimedia'] } } }, required: ['questions'] };
async function geminiGenerate(cours, n, status) {
  if (!S.set.apiKey) throw new Error("Ajoute d'abord ta clé Gemini dans Réglages.");
  const f = await dbGet('files', cours.id); if (!f) throw new Error("Ce cours n'a pas de PDF : ajoute-le d'abord.");
  if (f.blob.size > 18e6) throw new Error('PDF trop lourd pour un envoi direct (> 18 Mo). Utilise le copier-coller.');
  const b64 = await blobToB64(f.blob);
  const prompt = buildPrompt(cours, n);
  const models = [S.set.model, ...(S.set.models || [])].filter((m, i, a) => m && a.indexOf(m) === i);
  if (!models.length) models.push('gemini-flash-latest');
  let lastErr;
  for (const model of models.slice(0, 4)) {
    for (const withSchema of [true, false]) {
      status(`Génération avec ${model}…`);
      const body = { contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'application/pdf', data: b64 } }, { text: prompt }] }],
        generationConfig: Object.assign({ responseMimeType: 'application/json', maxOutputTokens: 65536 }, withSchema ? { responseSchema: SCHEMA } : {}) };
      let r, j;
      try { r = await fetch(GURL + `models/${model}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.set.apiKey }, body: JSON.stringify(body) }); j = await r.json(); }
      catch (e) { throw new Error('Pas de connexion internet (la génération en a besoin).'); }
      if (r.ok) {
        const txt = (j.candidates?.[0]?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
        if (!txt) { lastErr = new Error('Réponse vide (' + (j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || '?') + ')'); break; }
        return parseAI(txt);
      }
      lastErr = gErr(r.status, j);
      if (r.status === 403) break;
      if (r.status === 400 && withSchema) continue; // schéma refusé : on réessaie sans
      break; // 429 quota / 404 modèle / 5xx : modèle suivant
    }
  }
  throw lastErr || new Error('Échec de la génération');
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

/* ---------- moteur de rendu ---------- */
let A = {}, ai = 0;
const on = fn => { const k = 'a' + (ai++); A[k] = fn; return k; };
document.addEventListener('click', e => { const el = e.target.closest('[data-a]'); if (el && A[el.dataset.a]) { e.preventDefault(); A[el.dataset.a](el, e); } });
let view = { name: 'home' }, hist = [];
function go(name, p = {}, push = true) { if (push) hist.push(view); view = { name, ...p }; render(); scrollTo(0, 0); }
function back() { view = hist.pop() || { name: 'home' }; render(); }
function tab(name) { hist = []; go(name, {}, false); }
let timerId = null;
function render() {
  clearInterval(timerId); A = {}; ai = 0;
  const v = VIEWS[view.name] || VIEWS.home; $app.innerHTML = v(view); renderNav();
  if (v.after) v.after(view);
}
const ICONS = {
  home: '<path d="M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  erreurs: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M9 9l6 6M15 9l-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  exam: '<rect x="5" y="3.5" width="14" height="17" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  stats: '<path d="M5 20V11M12 20V5M19 20v-6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  settings: '<circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M5.5 18.5l2.1-2.1M16.4 7.6l2.1-2.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'
};
function renderNav() {
  if (['quiz', 'exam'].includes(view.name)) { $nav.style.display = 'none'; return; }
  $nav.style.display = '';
  const root = { home: 'home', matiere: 'home', cours: 'home', questions: 'home', erreurs: 'erreurs', examSetup: 'exam', examResult: 'exam', stats: 'stats', settings: 'settings' }[view.name] || 'home';
  const nE = erreurs().length;
  const tabs = [['home', 'Matières', 'home'], ['erreurs', 'Mes erreurs', 'erreurs'], ['examSetup', 'Examen', 'exam'], ['stats', 'Stats', 'stats'], ['settings', 'Réglages', 'settings']];
  $nav.innerHTML = tabs.map(([v, t, ic]) => `<button class="${root === ic ? 'on' : ''}" data-a="${on(() => tab(v))}"><svg viewBox="0 0 24 24">${ICONS[ic]}</svg>${ic === 'erreurs' && nE ? `<span class="badge">${nE}</span>` : ''}${t}</button>`).join('');
}

/* ---------- feuilles modales ---------- */
function sheet(html, bind) {
  const ov = document.createElement('div'); ov.className = 'ov';
  ov.innerHTML = `<div class="sheet">${html}</div>`; document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.addEventListener('click', e => { if (e.target === ov) close(); });
  bind && bind(ov.querySelector('.sheet'), close); return close;
}
function ask(title, { value = '', placeholder = '', ok = 'Valider' } = {}) {
  return new Promise(res => sheet(`<h2>${esc(title)}</h2><input type="text" id="sv" value="${esc(value)}" placeholder="${esc(placeholder)}"><div class="grid2" style="margin-top:14px"><button class="btn" id="sc">Annuler</button><button class="btn p" id="so">${esc(ok)}</button></div>`, (el, close) => {
    const i = el.querySelector('#sv'); setTimeout(() => i.focus(), 50);
    el.querySelector('#sc').onclick = () => { close(); res(null); };
    el.querySelector('#so').onclick = () => { close(); res(i.value.trim() || null); };
  }));
}
function confirmBox(text, ok = 'Confirmer', danger = true) {
  return new Promise(res => sheet(`<p style="font-size:17px">${esc(text)}</p><div class="grid2"><button class="btn" id="sc">Annuler</button><button class="btn ${danger ? 'd' : 'p'}" id="so">${esc(ok)}</button></div>`, (el, close) => {
    el.querySelector('#sc').onclick = () => { close(); res(false); }; el.querySelector('#so').onclick = () => { close(); res(true); };
  }));
}
function pickFile(accept, multiple = false) {
  return new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.accept = accept; i.multiple = multiple; i.onchange = () => res([...i.files]); i.click(); });
}
function zoom(src) { const z = document.createElement('div'); z.className = 'zoom'; z.innerHTML = `<button class="btn s">Fermer</button><img src="${src}">`; z.querySelector('button').onclick = () => z.remove(); document.body.appendChild(z); }

/* ---------- correction d'une question ---------- */
function correctionHTML(q, sel) {
  const ok = isRight(q, sel); const c = coursOf(q);
  return `<div class="verdict ${ok ? 'ok' : 'ko'}">${ok ? '✓ Juste' : '✗ Faux'}</div>
  <div class="legend">Vert : bonne case cochée · Rouge : cochée à tort · Orange : à cocher</div>
  ${q.propositions.map((p, i) => { const s = sel.has(i); const cls = p.vrai && s ? 'c-ok' : !p.vrai && s ? 'c-ko' : p.vrai ? 'c-miss' : '';
    return `<div class="opt ${cls}" style="cursor:default"><span class="l">${L(i)}</span><span><span class="vf" style="color:${p.vrai ? 'var(--ok)' : 'var(--ko)'}">${p.vrai ? 'VRAI' : 'FAUX'}</span>${esc(p.texte)}<span class="x">${esc(p.explication)}</span></span></div>`; }).join('')}
  ${q.explication ? `<div class="expl"><b>À retenir.</b> ${esc(q.explication)}${q.page ? `<div class="small" style="margin-top:6px">Cours « ${esc(c?.titre || '')} », page ${q.page}</div>` : ''}</div>` : ''}
  <div id="fig-${q.id}"></div>`;
}
async function fillFigure(q) {
  const box = document.getElementById('fig-' + q.id); if (!box) return;
  if (q.figure_page > 0) {
    const has = await dbGet('files', q.coursId);
    if (!has) { box.innerHTML = `<p class="small">Une figure du cours (p. ${q.figure_page}) illustre cette correction : ajoute le PDF du cours pour l'afficher.</p>`; return; }
    box.innerHTML = '<div class="spin"></div>';
    const im = await pageImage(q.coursId, q.figure_page).catch(() => null);
    if (im) {
      box.innerHTML = `<figure class="fig"><img src="${im.crop || im.full}" alt="Figure page ${q.figure_page} du cours"><figcaption>Figure du cours — page ${q.figure_page} · touche pour zoomer${im.crop ? ' · <a href="#" id="fp-' + q.id + '">voir la page entière</a>' : ''}</figcaption></figure>`;
      box.querySelector('img').onclick = () => zoom(im.crop || im.full);
      const lk = document.getElementById('fp-' + q.id); if (lk) lk.onclick = e => { e.preventDefault(); e.stopPropagation(); zoom(im.full); };
    } else box.innerHTML = ''; return;
  }
  if (q.image_wikimedia) {
    const w = await wikimedia(q);
    if (w) { box.innerHTML = `<figure class="fig"><img src="${esc(w.url)}" alt="${esc(q.image_wikimedia)}"><figcaption>Illustration : <a href="${esc(w.page)}" target="_blank" rel="noopener">${esc(w.title)}</a> (Wikimedia Commons)</figcaption></figure>`; box.querySelector('img').onclick = () => zoom(w.url); }
  }
}

/* ---------- écrans ---------- */
const VIEWS = {};
const bar = r => `<div class="bar"><i style="width:${r}%"></i></div>`;

VIEWS.home = () => {
  const items = S.matieres.slice().sort((a, b) => a.nom.localeCompare(b.nom, 'fr')).map(m => {
    const cs = coursOfMat(m.id); const st = statsOf(S.questions.filter(q => cs.some(c => c.id === q.coursId)));
    return `<button class="list-item" data-a="${on(() => go('matiere', { id: m.id }))}"><span class="grow"><span class="t">${esc(m.nom)}</span><br><span class="m">${cs.length} cours · ${st.total} QCM${st.seen ? ` · ${st.rate} % de réussite` : ''}</span></span><span class="chev">›</span></button>`;
  }).join('');
  return `<h1>Mes matières</h1><p class="sub">${S.questions.length} QCM au total · ${erreurs().length} à retravailler</p>
  ${items || `<div class="empty">Aucune matière pour l'instant.<br>Crée ta première matière (ex. « UE 15 – Pathologie MS II »)${S.questions.length ? '' : ', ou charge l\'exemple depuis Réglages'}.</div>`}
  <button class="btn p w" style="margin-top:10px" data-a="${on(async () => { const n = await ask('Nouvelle matière', { placeholder: 'ex. UE 15 – Pathologie MS II', ok: 'Créer' }); if (n) { const m = { id: uid(), nom: n }; S.matieres.push(m); await put('matieres', m); render(); } })}">+ Nouvelle matière</button>`;
};

VIEWS.matiere = ({ id }) => {
  const m = S.matieres.find(x => x.id === id); if (!m) return VIEWS.home();
  const cs = coursOfMat(id);
  return `<button class="back" data-a="${on(back)}">‹ Matières</button><h1>${esc(m.nom)}</h1>
  <p class="sub">${cs.length} cours</p>
  ${cs.map(c => { const st = statsOf(qOfCours(c.id)); return `<button class="list-item" data-a="${on(() => go('cours', { id: c.id }))}"><span class="grow"><span class="t">${esc(c.titre)}</span><br><span class="m">${st.total} QCM${st.seen ? ` · ${st.rate} % de réussite · ${st.err} erreur${st.err > 1 ? 's' : ''}` : ''}${c.pages ? ` · PDF ${c.pages} p.` : ' · sans PDF'}</span></span><span class="chev">›</span></button>`; }).join('') || '<div class="empty">Ajoute un cours : un titre et son PDF.</div>'}
  <button class="btn p w" style="margin-top:10px" data-a="${on(() => addCours(id))}">+ Ajouter un cours (PDF)</button>
  <div class="grid2" style="margin-top:22px"><button class="btn s" data-a="${on(async () => { const n = await ask('Renommer la matière', { value: m.nom }); if (n) { m.nom = n; await put('matieres', m); render(); } })}">Renommer</button>
  <button class="btn s d" data-a="${on(async () => { if (await confirmBox(`Supprimer « ${m.nom} », ses ${cs.length} cours et tous leurs QCM ?`, 'Supprimer')) { for (const c of cs) await removeCours(c.id); S.matieres = S.matieres.filter(x => x.id !== id); await del('matieres', id); back(); } })}">Supprimer</button></div>`;
};

async function addCours(matiereId) {
  const files = await pickFile('application/pdf', true); if (!files.length) return;
  for (const f of files) {
    const titre = files.length === 1 ? (await ask('Titre du cours', { value: f.name.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').replace(/^[0-9a-f]{8} /i, ''), ok: 'Ajouter' })) : f.name.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ');
    if (!titre) continue;
    const c = { id: uid(), matiereId, titre, createdAt: Date.now() };
    try { const { pages } = await pdfText(f, 10); c.pages = pages; } catch { toast('PDF illisible'); continue; }
    S.cours.push(c); await put('cours', c); await put('files', { k: c.id, blob: f });
  }
  render();
}
async function removeCours(id) {
  for (const q of qOfCours(id)) await del('questions', q.id);
  S.questions = S.questions.filter(q => q.coursId !== id); S.cours = S.cours.filter(c => c.id !== id);
  await del('cours', id); await del('files', id); docCache.delete(id);
}

VIEWS.cours = ({ id }) => {
  const c = S.cours.find(x => x.id === id); if (!c) return VIEWS.home();
  const qs = qOfCours(id), st = statsOf(qs), m = S.matieres.find(x => x.id === c.matiereId);
  return `<button class="back" data-a="${on(back)}">‹ ${esc(m?.nom || 'Retour')}</button><h1>${esc(c.titre)}</h1>
  <p class="sub">${c.pages ? `PDF ${c.pages} pages` : 'Pas de PDF'} · ${qs.length} QCM</p>
  ${st.seen ? `<div class="card"><div class="row"><b class="grow">${st.rate} % de réussite</b><span class="small">${st.seen}/${st.total} vues · ${st.err} erreur${st.err > 1 ? 's' : ''}</span></div>${bar(st.rate)}</div>` : ''}
  <button class="btn p w" ${qs.length ? '' : 'disabled'} data-a="${on(() => startTrain(qs, c.titre))}">S'entraîner sur ce cours</button>
  ${st.err ? `<button class="btn w" style="margin-top:8px" data-a="${on(() => startTrain(qs.filter(q => q.stats?.last === false), 'Erreurs – ' + c.titre))}">Refaire mes ${st.err} erreur${st.err > 1 ? 's' : ''}</button>` : ''}
  <h2>Ajouter des QCM</h2>
  <button class="btn w p" style="background:#1a73e8;border-color:#1a73e8" data-a="${on(() => genSheet(c))}">Générer avec Gemini</button>
  <button class="btn w" style="margin-top:8px" data-a="${on(() => copySheet(c))}">Copier-coller avec n'importe quelle IA</button>
  <h2>Gérer</h2>
  <button class="list-item" data-a="${on(() => go('questions', { id }))}"><span class="grow"><span class="t">Voir et modifier les questions</span><br><span class="m">${qs.filter(q => q.flag).length ? qs.filter(q => q.flag).length + ' signalée(s)' : 'Liste, correction, suppression'}</span></span><span class="chev">›</span></button>
  <div class="grid2"><button class="btn s" data-a="${on(async () => { const f = (await pickFile('application/pdf'))[0]; if (!f) return; try { c.pages = (await pdfText(f, 10)).pages; } catch { return toast('PDF illisible'); } await put('files', { k: c.id, blob: f }); docCache.delete(c.id); [...pageCache.keys()].filter(k => k.startsWith(c.id)).forEach(k => pageCache.delete(k)); await put('cours', c); toast('PDF enregistré'); render(); })}">${c.pages ? 'Remplacer le PDF' : 'Ajouter le PDF'}</button>
  <button class="btn s" data-a="${on(async () => { const n = await ask('Renommer le cours', { value: c.titre }); if (n) { c.titre = n; await put('cours', c); render(); } })}">Renommer</button></div>
  <button class="btn s d w" style="margin-top:10px" data-a="${on(async () => { if (await confirmBox(`Supprimer ce cours et ses ${qs.length} QCM ?`, 'Supprimer')) { await removeCours(id); back(); } })}">Supprimer le cours</button>`;
};

/* --- génération Gemini --- */
function genSheet(c) {
  if (!S.set.apiKey) { toast('Ajoute ta clé Gemini dans Réglages (gratuit)'); return tab('settings'); }
  if (!c.pages) return toast("Ajoute d'abord le PDF du cours");
  sheet(`<h2>Générer des QCM</h2><p class="small">Gemini lit le PDF du cours et rédige des QCM dans le style de tes annales${S.annales.length ? '' : ' (aucune annale importée : ajoute-en dans Réglages pour coller au style de l\'examen)'}.</p>
  <label class="f">Nombre de QCM</label><select id="gn"><option>10</option><option selected>15</option><option>20</option><option>30</option></select>
  <div id="gs" style="margin-top:16px"></div>
  <div class="grid2" style="margin-top:14px"><button class="btn" id="gc">Fermer</button><button class="btn p" id="go">Générer</button></div>`, (el, close) => {
    el.querySelector('#gc').onclick = close;
    el.querySelector('#go').onclick = async () => {
      const b = el.querySelector('#go'), box = el.querySelector('#gs'); b.disabled = true; const t0 = Date.now();
      let msg = 'Envoi du cours…'; const tick = setInterval(() => box.innerHTML = `<div class="spin"></div><p class="small" style="text-align:center">${esc(msg)} ${Math.round((Date.now() - t0) / 1000)} s<br>Compte 30 s à 2 min. Garde l'appli ouverte.</p>`, 500);
      try {
        const arr = await geminiGenerate(c, +el.querySelector('#gn').value, s => msg = s);
        const r = addQuestions(c.id, arr); clearInterval(tick);
        box.innerHTML = `<div class="verdict ok">${r.added} QCM ajoutés${r.skipped ? ` · ${r.skipped} ignoré(s)` : ''}</div>`; b.disabled = false; b.textContent = 'En générer d\'autres'; render();
      } catch (e) {
        clearInterval(tick); b.disabled = false;
        box.innerHTML = `<div class="verdict ko" style="font-size:15px;font-weight:500;overflow-wrap:anywhere">${esc(e.message).replace(/(https:\/\/\S+)/, '<a href="$1" target="_blank" rel="noopener">$1</a>')}</div><p class="small">${/429|quota|RESOURCE/i.test(e.message) ? 'Quota gratuit atteint pour le moment : réessaie plus tard ou ' : ''}Tu peux utiliser le copier-coller avec n'importe quelle IA.</p><button class="btn w" id="gcp">Passer au copier-coller</button>`;
        box.querySelector('#gcp').onclick = () => { close(); copySheet(c); };
      }
    };
  });
}

/* --- copier-coller avec n'importe quelle IA --- */
function copySheet(c) {
  sheet(`<h2>Copier-coller avec une IA</h2>
  <p class="small"><b>1.</b> Copie le prompt. <b>2.</b> Ouvre ChatGPT, Claude, Gemini…, colle-le et <b>joins le PDF du cours</b>. <b>3.</b> Copie toute la réponse de l'IA et colle-la ci-dessous.</p>
  <div class="row"><label class="f grow" style="margin:0">Nombre de QCM</label><select id="cn" style="width:110px"><option>10</option><option selected>15</option><option>20</option><option>30</option></select></div>
  <label class="chk"><input type="checkbox" id="ct"> Mettre le texte du cours dans le prompt (si ton IA ne prend pas les PDF)</label>
  <button class="btn p w" id="cc" style="margin-top:12px">1. Copier le prompt</button>
  <label class="f">3. Colle ici la réponse de l'IA</label><textarea id="cr" placeholder='{"questions":[ … ]}'></textarea>
  <div id="cm"></div>
  <div class="grid2" style="margin-top:12px"><button class="btn" id="cx">Fermer</button><button class="btn p" id="ci">Importer</button></div>`, (el, close) => {
    el.querySelector('#cx').onclick = close;
    el.querySelector('#cc').onclick = async () => {
      const b = el.querySelector('#cc'); b.disabled = true; b.textContent = 'Préparation…';
      let text = '';
      if (el.querySelector('#ct').checked) { const f = await dbGet('files', c.id); if (f) text = (await pdfText(f.blob, 120000)).text; else toast("Pas de PDF pour ce cours"); }
      const p = buildPrompt(c, +el.querySelector('#cn').value, { copy: true, courseText: text });
      try { await navigator.clipboard.writeText(p); b.textContent = '✓ Prompt copié — colle-le dans ton IA'; }
      catch { el.querySelector('#cr').value = p; b.textContent = 'Copie bloquée : prompt placé dans la zone ci-dessous'; }
      b.disabled = false;
    };
    el.querySelector('#ci').onclick = () => {
      const box = el.querySelector('#cm');
      try { const r = addQuestions(c.id, parseAI(el.querySelector('#cr').value)); box.innerHTML = `<div class="verdict ok">${r.added} QCM ajoutés${r.skipped ? ` · ${r.skipped} ignoré(s)` : ''}</div>`; el.querySelector('#cr').value = ''; render(); }
      catch (e) { box.innerHTML = `<div class="verdict ko" style="font-size:15px">${esc(e.message)}</div>`; }
    };
  });
}

/* --- liste et édition des questions --- */
VIEWS.questions = ({ id, open }) => {
  const c = S.cours.find(x => x.id === id); const qs = qOfCours(id).sort((a, b) => (b.flag | 0) - (a.flag | 0) || a.createdAt - b.createdAt);
  return `<button class="back" data-a="${on(back)}">‹ ${esc(c?.titre || 'Retour')}</button><h1>Questions</h1><p class="sub">${qs.length} QCM · touche une question pour voir sa correction</p>
  ${qs.map((q, n) => `<div class="card"><div class="row" data-a="${on(() => { view.open = view.open === q.id ? null : q.id; render(); if (view.open) fillFigure(q); })}" style="cursor:pointer"><span class="grow"><b>${n + 1}.</b> ${q.flag ? '⚑ ' : ''}${esc(q.enonce)}</span>${q.stats ? `<span class="pill" style="${q.stats.last ? 'background:var(--okbg);color:var(--ok)' : ''}">${q.stats.last ? '✓' : '✗'} ${q.stats.ok}/${q.stats.n}</span>` : ''}</div>
   ${open === q.id ? `<div style="margin-top:10px">${correctionHTML(q, new Set(q.propositions.map((p, i) => p.vrai ? i : -1)))}</div>
   <div class="grid2"><button class="btn s" data-a="${on(() => editQ(q))}">Modifier</button><button class="btn s" data-a="${on(() => { q.flag = !q.flag; put('questions', q); render(); })}">${q.flag ? 'Retirer le signalement' : 'Signaler une erreur'}</button></div>
   <button class="btn s d w" style="margin-top:8px" data-a="${on(async () => { if (await confirmBox('Supprimer cette question ?', 'Supprimer')) { S.questions = S.questions.filter(x => x.id !== q.id); await del('questions', q.id); render(); } })}">Supprimer</button>` : ''}</div>`).join('') || '<div class="empty">Aucune question : génère-en depuis la page du cours.</div>'}`;
};
VIEWS.questions.after = v => { const q = S.questions.find(x => x.id === v.open); if (q) fillFigure(q); };
function editQ(q) {
  sheet(`<h2>Modifier la question</h2><label class="f">Énoncé</label><textarea id="e0" style="min-height:70px;font-family:inherit;font-size:16px">${esc(q.enonce)}</textarea>
  ${q.propositions.map((p, i) => `<div class="card"><label class="chk" style="border:0;padding-top:0"><input type="checkbox" id="v${i}" ${p.vrai ? 'checked' : ''}> <b>${L(i)}</b> — vraie</label><textarea id="t${i}" style="min-height:60px;font-family:inherit;font-size:16px">${esc(p.texte)}</textarea><label class="f">Explication</label><textarea id="x${i}" style="min-height:60px;font-family:inherit;font-size:15px">${esc(p.explication)}</textarea></div>`).join('')}
  <label class="f">À retenir</label><textarea id="eg" style="min-height:70px;font-family:inherit;font-size:15px">${esc(q.explication)}</textarea>
  <div class="grid2"><div><label class="f">Page</label><input type="number" id="ep" value="${q.page || 0}"></div><div><label class="f">Page de la figure (0 = aucune)</label><input type="number" id="ef" value="${q.figure_page || 0}"></div></div>
  <div class="grid2" style="margin-top:14px"><button class="btn" id="ec">Annuler</button><button class="btn p" id="es">Enregistrer</button></div>`, (el, close) => {
    el.querySelector('#ec').onclick = close;
    el.querySelector('#es').onclick = () => {
      const props = q.propositions.map((p, i) => ({ texte: el.querySelector('#t' + i).value.trim(), vrai: el.querySelector('#v' + i).checked, explication: el.querySelector('#x' + i).value.trim() }));
      if (!props.some(p => p.vrai)) return toast('Il faut au moins une proposition vraie');
      Object.assign(q, { enonce: el.querySelector('#e0').value.trim(), propositions: props, explication: el.querySelector('#eg').value.trim(), page: +el.querySelector('#ep').value || 0, figure_page: +el.querySelector('#ef').value || 0, flag: false });
      put('questions', q); close(); render();
    };
  });
}

/* --- entraînement (correction après chaque question) --- */
let ses = null;
function startTrain(qs, title) {
  if (!qs.length) return toast('Aucune question');
  // ordre : jamais vues, puis ratées, puis réussies (chaque groupe mélangé)
  const order = [...shuffle(qs.filter(q => !q.stats)), ...shuffle(qs.filter(q => q.stats && !q.stats.last)), ...shuffle(qs.filter(q => q.stats?.last))];
  ses = { mode: 'train', title, ids: order.map(q => q.id), i: 0, sel: new Set(), done: false, score: 0, wrong: [] };
  go('quiz', {}, view.name !== 'quiz');
}
VIEWS.quiz = () => {
  const q = S.questions.find(x => x.id === ses.ids[ses.i]);
  if (!q || ses.i >= ses.ids.length) {
    return `<h1>Séance terminée</h1><p class="sub">${esc(ses.title)}</p><div class="card" style="text-align:center"><div style="font-size:44px;font-weight:800">${ses.score}/${ses.ids.length}</div><div class="small">${pct(ses.score, ses.ids.length)} % de réussite</div></div>
    ${ses.wrong.length ? `<button class="btn p w" data-a="${on(() => startTrain(ses.wrong.map(id => S.questions.find(q => q.id === id)).filter(Boolean), 'Ratées – ' + ses.title))}">Refaire les ${ses.wrong.length} ratée${ses.wrong.length > 1 ? 's' : ''}</button>` : ''}
    <button class="btn w" style="margin-top:8px" data-a="${on(back)}">Terminer</button>`;
  }
  const c = coursOf(q);
  return `<div class="qhead"><button class="back" data-a="${on(async () => { if (ses.i === 0 || await confirmBox('Quitter la séance ?', 'Quitter')) back(); })}">✕ Quitter</button><span>${ses.i + 1} / ${ses.ids.length}</span></div>
  <div class="prog"><i style="width:${pct(ses.i, ses.ids.length)}%"></i></div>
  <div class="small">${esc(matOf(q)?.nom || '')} › ${esc(c?.titre || '')}</div>
  <div class="enonce">${esc(q.enonce)}</div>
  ${ses.done ? correctionHTML(q, ses.sel) : q.propositions.map((p, i) => `<button class="opt ${ses.sel.has(i) ? 'sel' : ''}" data-a="${on(() => { ses.sel.has(i) ? ses.sel.delete(i) : ses.sel.add(i); render(); })}"><span class="l">${L(i)}</span><span>${esc(p.texte)}</span></button>`).join('')}
  <div class="sticky">${ses.done
    ? `<div class="row"><button class="btn s" data-a="${on(() => { q.flag = true; put('questions', q); toast('Question signalée : tu pourras la corriger dans la liste du cours'); })}">⚑ Signaler</button><button class="btn p grow" data-a="${on(() => { ses.i++; ses.sel = new Set(); ses.done = false; render(); scrollTo(0, 0); })}">Question suivante ›</button></div>`
    : `<button class="btn p w" ${ses.sel.size ? '' : 'disabled'} data-a="${on(() => { ses.done = true; const ok = isRight(q, ses.sel); record(q, ok); if (ok) ses.score++; else ses.wrong.push(q.id); render(); })}">Valider</button>`}</div>`;
};
VIEWS.quiz.after = () => { if (ses?.done) fillFigure(S.questions.find(x => x.id === ses.ids[ses.i])); };

/* --- mes erreurs --- */
VIEWS.erreurs = () => {
  const er = erreurs();
  const groups = S.matieres.map(m => ({ m, qs: er.filter(q => matOf(q)?.id === m.id) })).filter(g => g.qs.length);
  return `<h1>Mes erreurs</h1><p class="sub">Les questions ratées à leur dernier passage. Une question réussie sort de la liste.</p>
  ${er.length ? `<button class="btn p w" data-a="${on(() => startTrain(er, 'Toutes mes erreurs'))}">Refaire toutes mes erreurs (${er.length})</button>
  ${groups.map(g => `<button class="list-item" data-a="${on(() => startTrain(g.qs, 'Erreurs – ' + g.m.nom))}"><span class="grow"><span class="t">${esc(g.m.nom)}</span><br><span class="m">${g.qs.length} question${g.qs.length > 1 ? 's' : ''} à revoir</span></span><span class="chev">›</span></button>`).join('')}` : '<div class="empty">Aucune erreur en attente. 👌</div>'}`;
};

/* --- examen blanc --- */
VIEWS.examSetup = () => {
  const ms = S.matieres.filter(m => S.questions.some(q => matOf(q)?.id === m.id));
  const st = view.sel || (view.sel = new Set(ms.map(m => m.id)));
  const pool = S.questions.filter(q => st.has(matOf(q)?.id));
  return `<h1>Examen blanc</h1><p class="sub">Questions tirées au hasard dans les matières choisies, correction à la fin, barème tout ou rien.</p>
  ${ms.length ? `<div class="card">${ms.map(m => { const n = S.questions.filter(q => matOf(q)?.id === m.id).length; return `<label class="chk"><input type="checkbox" ${st.has(m.id) ? 'checked' : ''} data-a="${on(() => { st.has(m.id) ? st.delete(m.id) : st.add(m.id); render(); })}"><span class="grow">${esc(m.nom)}</span><span class="small">${n} QCM</span></label>`; }).join('')}</div>
  <div class="grid2"><div><label class="f">Nombre de questions</label><select id="xn">${[10, 20, 30, 40, 60].filter(n => n < pool.length).map(n => `<option ${n === 20 ? 'selected' : ''}>${n}</option>`).join('')}<option value="${pool.length}" ${pool.length <= 20 ? 'selected' : ''}>Toutes (${pool.length})</option></select></div>
  <div><label class="f">Chrono (minutes, 0 = sans)</label><input type="number" id="xt" value="${Math.min(60, Math.round(Math.min(20, pool.length) * 1.5))}" min="0"></div></div>
  <button class="btn p w" style="margin-top:16px" ${pool.length ? '' : 'disabled'} data-a="${on(() => {
    const n = +document.getElementById('xn').value, t = +document.getElementById('xt').value || 0;
    ses = { mode: 'exam', ids: shuffle(pool).slice(0, n).map(q => q.id), i: 0, ans: {}, end: t ? Date.now() + t * 60000 : 0, mats: [...st] };
    go('exam');
  })}">Commencer l'examen</button>` : '<div class="empty">Ajoute des QCM dans tes cours pour lancer un examen.</div>'}`;
};
VIEWS.exam = () => {
  const q = S.questions.find(x => x.id === ses.ids[ses.i]); const sel = ses.ans[q.id] || (ses.ans[q.id] = new Set());
  const answered = ses.ids.filter(id => ses.ans[id]?.size).length;
  return `<div class="qhead"><button class="back" data-a="${on(async () => { if (await confirmBox("Abandonner l'examen ? Rien ne sera enregistré.", 'Abandonner')) back(); })}">✕</button><span>${ses.i + 1} / ${ses.ids.length}</span>${ses.end ? '<span class="timer" id="tm"></span>' : `<span class="small">${answered} répondue${answered > 1 ? 's' : ''}</span>`}</div>
  <div class="prog"><i style="width:${pct(answered, ses.ids.length)}%"></i></div>
  <div class="small">${esc(matOf(q)?.nom || '')}</div><div class="enonce">${esc(q.enonce)}</div>
  ${q.propositions.map((p, i) => `<button class="opt ${sel.has(i) ? 'sel' : ''}" data-a="${on(() => { sel.has(i) ? sel.delete(i) : sel.add(i); render(); })}"><span class="l">${L(i)}</span><span>${esc(p.texte)}</span></button>`).join('')}
  <div class="dots">${ses.ids.map((id, k) => `<button class="${ses.ans[id]?.size ? 'a' : ''} ${k === ses.i ? 'cur' : ''}" data-a="${on(() => { ses.i = k; render(); })}">${k + 1}</button>`).join('')}</div>
  <div class="sticky"><div class="grid2"><button class="btn" ${ses.i ? '' : 'disabled'} data-a="${on(() => { ses.i--; render(); scrollTo(0, 0); })}">‹ Précédente</button>
  ${ses.i < ses.ids.length - 1 ? `<button class="btn p" data-a="${on(() => { ses.i++; render(); scrollTo(0, 0); })}">Suivante ›</button>` : `<button class="btn p" data-a="${on(finishExam)}">Terminer</button>`}</div>
  ${ses.i < ses.ids.length - 1 ? `<button class="btn s w" style="margin-top:8px" data-a="${on(finishExam)}">Terminer l'examen</button>` : ''}</div>`;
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
  view = { name: 'examResult' }; render(); scrollTo(0, 0);
}
VIEWS.examResult = ({ open }) => {
  const r = ses.res, ok = r.filter(x => x.ok).length;
  const byM = {}; for (const x of r) { const m = matOf(S.questions.find(q => q.id === x.id)); const k = m?.nom || '?'; (byM[k] = byM[k] || [0, 0])[1]++; if (x.ok) byM[k][0]++; }
  return `<h1>Résultat</h1><div class="card" style="text-align:center"><div style="font-size:48px;font-weight:800">${ok}/${r.length}</div><div class="small">${pct(ok, r.length)} % · note sur 20 : ${(20 * ok / r.length).toFixed(1)}</div></div>
  ${Object.entries(byM).map(([k, [a, b]]) => `<div class="card"><div class="row"><span class="grow">${esc(k)}</span><b>${a}/${b}</b></div>${bar(pct(a, b))}</div>`).join('')}
  <h2>Correction</h2>${r.map((x, k) => { const q = S.questions.find(y => y.id === x.id); return `<div class="card"><div class="row" style="cursor:pointer" data-a="${on(() => { view.open = view.open === q.id ? null : q.id; render(); })}"><span class="pill" style="${x.ok ? 'background:var(--okbg);color:var(--ok)' : 'background:var(--kobg);color:var(--ko)'}">${x.ok ? '✓' : '✗'}</span><span class="grow"><b>${k + 1}.</b> ${esc(q.enonce)}</span></div>${open === q.id ? `<div style="margin-top:10px">${correctionHTML(q, ses.ans[q.id] || new Set())}</div>` : ''}</div>`; }).join('')}
  <button class="btn p w" style="margin-top:10px" data-a="${on(() => tab('examSetup'))}">Nouvel examen</button>`;
};
VIEWS.examResult.after = v => { const q = S.questions.find(x => x.id === v.open); if (q) fillFigure(q); };

/* --- statistiques --- */
VIEWS.stats = ({ open }) => {
  const g = statsOf(S.questions);
  return `<h1>Statistiques</h1><p class="sub">Réussite = questions réussies à leur dernier passage, parmi celles déjà vues.</p>
  <div class="grid2"><div class="card"><div style="font-size:30px;font-weight:800">${g.rate} %</div><div class="small">réussite globale</div></div><div class="card"><div style="font-size:30px;font-weight:800">${g.seen}/${g.total}</div><div class="small">QCM déjà travaillés</div></div></div>
  ${S.matieres.map(m => { const cs = coursOfMat(m.id); const st = statsOf(S.questions.filter(q => cs.some(c => c.id === q.coursId)));
    return `<div class="card"><div class="row" style="cursor:pointer" data-a="${on(() => { view.open = view.open === m.id ? null : m.id; render(); })}"><b class="grow">${esc(m.nom)}</b><span>${st.seen ? st.rate + ' %' : '—'}</span></div>${bar(st.rate)}<div class="small" style="margin-top:6px">${st.seen}/${st.total} vues · ${st.err} erreur${st.err > 1 ? 's' : ''} · couverture ${pct(st.seen, st.total)} %</div>
    ${open === m.id ? cs.map(c => { const s = statsOf(qOfCours(c.id)); return `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--line)"><div class="row"><span class="grow">${esc(c.titre)}</span><span>${s.seen ? s.rate + ' %' : '—'}</span></div>${bar(s.rate)}<div class="small">${s.seen}/${s.total} vues · ${s.err} erreur${s.err > 1 ? 's' : ''}</div></div>`; }).join('') : ''}</div>`; }).join('') || '<div class="empty">Pas encore de données.</div>'}`;
};

/* --- réglages --- */
VIEWS.settings = () => `<h1>Réglages</h1>
  <h2>Clé Gemini (gratuite)</h2>
  <p class="small">Crée une clé gratuite sur <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> (compte Google, sans carte bancaire), puis colle-la ici. Elle reste uniquement sur ce téléphone.</p>
  <input type="password" id="k" value="${esc(S.set.apiKey)}" placeholder="AIza…" autocomplete="off">
  <button class="btn p w" style="margin-top:8px" data-a="${on(async (b) => {
    const k = document.getElementById('k').value.trim(); if (!k) return; b.disabled = true; b.textContent = 'Vérification…';
    try { const ms = await listModels(k); S.set.apiKey = k; S.set.models = ms; if (!ms.includes(S.set.model)) S.set.model = ms[0] || ''; await saveSet(); toast(`Clé valide · ${ms.length} modèle(s) disponible(s)`); render(); }
    catch (e) { b.disabled = false; b.textContent = 'Enregistrer et tester la clé'; toast('Clé refusée : ' + e.message, 4000); }
  })}">Enregistrer et tester la clé</button>
  ${S.set.models?.length ? `<label class="f">Modèle utilisé</label><select onchange="window.__setModel(this.value)">${S.set.models.map(m => `<option ${m === S.set.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select><p class="small">Si le quota gratuit d'un modèle est atteint, l'appli essaie automatiquement les suivants.</p>` : ''}
  <h2>Annales (modèles de style)</h2>
  <p class="small">Les annales servent d'exemples à l'IA pour que les QCM ressemblent à ceux de l'examen.</p>
  ${S.annales.map(a => `<div class="card row"><span class="grow"><b>${esc(a.nom)}</b><br><span class="small">${a.matiereId ? esc(S.matieres.find(m => m.id === a.matiereId)?.nom || '') : 'Toutes les matières'} · ${Math.round(a.texte.length / 1000)} k caractères</span></span><button class="btn s d" data-a="${on(async () => { if (await confirmBox(`Supprimer « ${a.nom} » ?`, 'Supprimer')) { S.annales = S.annales.filter(x => x.id !== a.id); await del('annales', a.id); render(); } })}">Suppr.</button></div>`).join('')}
  <button class="btn w" data-a="${on(addAnnales)}">+ Importer des annales (PDF)</button>
  <h2>Sauvegarde</h2>
  <p class="small">Tout est stocké sur ce téléphone. Fais une sauvegarde de temps en temps (Fichiers / iCloud) pour ne rien perdre.</p>
  <div class="grid2"><button class="btn" data-a="${on(() => exportAll(true))}">Exporter (avec PDF)</button><button class="btn" data-a="${on(importAll)}">Restaurer</button></div>
  <button class="btn s w" style="margin-top:8px" data-a="${on(() => exportAll(false))}">Exporter seulement les QCM (léger)</button>
  <h2>Exemple</h2>
  <button class="btn w" data-a="${on(loadDemo)}">Charger 12 QCM d'exemple (UE 15 – Luxation congénitale de hanche)</button>
  <p class="small" style="margin-top:24px">Révisions Kiné · ${S.questions.length} QCM · ${S.cours.length} cours</p>`;
window.__setModel = m => { S.set.model = m; saveSet(); toast('Modèle : ' + m); };

async function addAnnales() {
  const files = await pickFile('application/pdf', true); if (!files.length) return;
  const opts = `<option value="">Toutes les matières</option>` + S.matieres.map(m => `<option value="${m.id}">${esc(m.nom)}</option>`).join('');
  const mat = await new Promise(res => sheet(`<h2>Ces annales concernent…</h2><select id="am">${opts}</select><button class="btn p w" style="margin-top:14px" id="ao">Importer</button>`, (el, close) => { el.querySelector('#ao').onclick = () => { const v = el.querySelector('#am').value; close(); res(v); }; }));
  for (const f of files) {
    try { const { text } = await pdfText(f, 40000); const a = { id: uid(), nom: f.name.replace(/\.pdf$/i, '').replace(/^[0-9a-f]{8}-/i, ''), matiereId: mat || '', texte: text.replace(/\[Page \d+\]\n/g, '').trim() }; S.annales.push(a); await put('annales', a); }
    catch { toast('Impossible de lire ' + f.name); }
  }
  render();
}
async function exportAll(withPdf) {
  toast('Préparation de la sauvegarde…');
  const out = { app: 'revisions-kine', v: 1, date: new Date().toISOString(), matieres: S.matieres, cours: S.cours, questions: S.questions, annales: S.annales, pdfs: {} };
  if (withPdf) for (const c of S.cours) { const f = await dbGet('files', c.id); if (f) out.pdfs[c.id] = await blobToB64(f.blob); }
  const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
  const name = `revisions-kine-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  // nouveau geste de l'utilisateur obligatoire sur iPhone pour partager / télécharger
  sheet(`<h2>Sauvegarde prête</h2><p class="small">${esc(name)} · ${(blob.size / 1e6).toFixed(1)} Mo. Choisis « Enregistrer dans Fichiers » (iCloud Drive) pour la garder.</p><button class="btn p w" id="xs">Enregistrer le fichier</button>`, (el, close) => {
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
  for (const [k, b] of Object.entries(d.pdfs || {})) await put('files', { k, blob: b64ToBlob(b, 'application/pdf') });
  docCache.clear(); pageCache.clear(); toast('Sauvegarde restaurée'); tab('home');
}
async function loadDemo() {
  let m = S.matieres.find(x => /UE ?15/i.test(x.nom));
  if (!m) { m = { id: uid(), nom: 'UE 15 – Pathologie MS II' }; S.matieres.push(m); await put('matieres', m); }
  let c = S.cours.find(x => x.matiereId === m.id && /hanche/i.test(x.titre));
  if (!c) { c = { id: uid(), matiereId: m.id, titre: 'Luxation congénitale de hanche', createdAt: Date.now() }; S.cours.push(c); await put('cours', c); }
  const d = await (await fetch('demo/exemple-lch.json')).json(); const r = addQuestions(c.id, d.questions);
  toast(`${r.added} QCM d'exemple ajoutés${c.pages ? '' : ' · ajoute le PDF du cours pour voir les figures'}`); hist = []; go('cours', { id: c.id }, false);
}

/* ---------- démarrage ---------- */
(async () => {
  try {
    db = await openDB();
    [S.matieres, S.cours, S.questions, S.annales] = await Promise.all(['matieres', 'cours', 'questions', 'annales'].map(dbAll));
    const st = await dbGet('kv', 'settings'); if (st) S.set = Object.assign(S.set, st.v);
    navigator.storage?.persist?.().catch(() => {});
  } catch (e) { $app.innerHTML = `<div class="empty">Stockage indisponible sur ce navigateur (${esc(e.message || e)}).</div>`; return; }
  render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
