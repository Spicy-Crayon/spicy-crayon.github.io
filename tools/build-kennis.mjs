#!/usr/bin/env node
// De "cracker" voor PathHopper: leest alle brochures in kennis/bronnen/ (pdf, epub, md, txt, html), haalt de tekst eruit,
// knipt die in stukjes van ongeveer 200 woorden (met bronnaam en pagina) en schrijft kennis/index.json.
// De app haalt dat bestand online op (geen APK-build nodig) en zoekt erin als je de assistent iets vraagt.
// Alleen ingebouwde Node-modules; voor pdf en epub wordt `pdftotext` (poppler-utils) en `unzip` gebruikt (staan op GitHub-runners of worden door de workflow geinstalleerd).
// Ronde 226: bij elk stukje kunnen ook vectoren ("betekenis") komen, zodat de app op betekenis kan zoeken en niet enkel op woorden:
//   - Gemini-vectoren als de omgevingsvariabele GEMINI_API_KEY gezet is (GitHub-secret), model gemini-embedding-001, 256 getallen per stukje;
//   - vectoren van het lokale model (Xenova/multilingual-e5-small, 384 getallen) als KENNIS_LOCAL=1 en het npm-pakket @huggingface/transformers geinstalleerd is.
// Vectoren die er al in de vorige index.json stonden voor exact dezelfde tekst worden hergebruikt (geen nieuwe aanvragen of rekenwerk voor ongewijzigde brochures).
// Zonder sleutel en zonder lokaal model is de index gewoon zoals voorheen (enkel tekst).
// Gebruik:  node tools/build-kennis.mjs [bronmap] [uitvoerbestand]
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, extname, basename } from 'node:path';

const SRC = process.argv[2] || 'kennis/bronnen';
const OUT = process.argv[3] || 'kennis/index.json';
const CHUNK_WORDS = 200, MAX_WORDS = 260, OVERLAP = 30, MIN_WORDS = 12;
const GEMINI_BATCH = Number(process.env.GEMINI_BATCH) || 25, GSCALE = process.env.GEMINI_SLEEP_SCALE === undefined ? 1 : Number(process.env.GEMINI_SLEEP_SCALE), GEMINI_MODEL = 'gemini-embedding-001', GEMINI_DIM = 256, GEMINI_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com';
const LOCAL_MODEL = 'Xenova/multilingual-e5-small', LOCAL_DIM = 384;
const warnings = [];
const warn = (m) => { warnings.push(m); console.log('::warning::' + m); };

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const decodeEntities = (s) => s
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(+n); } catch { return ' '; } })
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch { return ' '; } });
const stripHtml = (h) => decodeEntities(String(h)
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>|<br\s*\/?>/gi, '\n\n')
  .replace(/<[^>]+>/g, ' '));

// Schoonmaken: afbrekingen aan regeleinden herstellen, losse regeleinden binnen een alinea samenvoegen, alinea's behouden.
function clean(t){
  return String(t).replace(/\r/g, '').replace(/­/g, '').replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2')
    .split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
// Alinea's -> stukjes van ~CHUNK_WORDS woorden; een heel lange alinea wordt in vensters met overlap geknipt.
function chunkParagraphs(paras){
  const out = []; let cur = [], n = 0;
  const flush = () => { if (n >= MIN_WORDS) out.push(cur.join(' ')); cur = []; n = 0; };
  for (const p of paras){
    const w = p.split(' ');
    if (w.length > MAX_WORDS){
      flush();
      for (let i = 0; i < w.length; i += CHUNK_WORDS - OVERLAP){
        const part = w.slice(i, i + CHUNK_WORDS);
        if (part.length >= MIN_WORDS) out.push(part.join(' '));
        if (i + CHUNK_WORDS >= w.length) break;
      }
      continue;
    }
    if (n + w.length > MAX_WORDS) flush();
    cur.push(p); n += w.length;
    if (n >= CHUNK_WORDS) flush();
  }
  flush();
  return out;
}

// Per bestandstype: lijst van { page, text }. Pagina = paginanummer (pdf) of hoofdstuknummer (epub); 0 = geen pagina's (md, txt, html).
function extractPdf(file){
  const txt = run('pdftotext', ['-enc', 'UTF-8', file, '-']);
  const pages = txt.split('\f'); if (pages.length && !pages[pages.length - 1].trim()) pages.pop();
  return pages.map((t, i) => ({ page: i + 1, text: t }));
}
function extractEpub(file){
  const read = (name) => run('unzip', ['-p', file, name]);
  const container = read('META-INF/container.xml');
  const opfPath = (container.match(/full-path="([^"]+)"/) || [])[1];
  if (!opfPath) throw new Error('geen OPF-bestand gevonden');
  const opf = read(opfPath), dir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const manifest = {};
  for (const m of opf.matchAll(/<item\b[^>]*>/g)){
    const id = (m[0].match(/\bid="([^"]+)"/) || [])[1], href = (m[0].match(/\bhref="([^"]+)"/) || [])[1];
    if (id && href) manifest[id] = decodeURIComponent(href);
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/g)].map(m => manifest[m[1]]).filter(Boolean);
  return spine.map((href, i) => { let t = ''; try { t = stripHtml(read(dir + href)); } catch { warn(`${basename(file)}: hoofdstuk ${href} niet te lezen`); } return { page: i + 1, text: t }; });
}
function extract(file){
  const ext = extname(file).toLowerCase();
  if (ext === '.pdf') return extractPdf(file);
  if (ext === '.epub') return extractEpub(file);
  if (ext === '.md' || ext === '.txt') return [{ page: 0, text: readFileSync(file, 'utf8') }];
  if (ext === '.html' || ext === '.htm') return [{ page: 0, text: stripHtml(readFileSync(file, 'utf8')) }];
  return null;
}
// Taal raden (nl/de/en/fr) op de meest voorkomende woorden; alleen een hulpmiddel, te overschrijven in _info.json.
function guessLang(text){
  const sets = { nl: ' de het een en van naar niet ook voor met ', de: ' der die das und nicht mit von ist ein eine auch ', en: ' the and of to is with for you are this ', fr: ' le la les des et est pour avec dans une ' };
  const t = ' ' + text.slice(0, 20000).toLowerCase().replace(/[^\p{L}]+/gu, ' ') + ' ';
  let best = '', bs = 0;
  for (const [l, w] of Object.entries(sets)){ let s = 0; for (const x of w.trim().split(' ')) s += t.split(' ' + x + ' ').length - 1; if (s > bs){ bs = s; best = l; } }
  return best;
}

// ---- vectoren (Ronde 226) ----
const sha = (s) => createHash('sha1').update(s).digest('hex');
function toB64(vec){   // vector normaliseren (lengte 1) en als 8-bit getallen (-127..127) in base64 zetten
  let n = 0; for (const x of vec) n += x * x; n = Math.sqrt(n) || 1;
  const q = new Int8Array(vec.length); for (let i = 0; i < vec.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(vec[i] / n * 127)));
  return Buffer.from(q.buffer).toString('base64');
}
// Test-omgeving (geen echte aanvragen): KENNIS_EMBED_MOCK=1 maakt vectoren uit de woorden zelf. De app gebruikt dezelfde functie in zijn test.
function mockVec(text, dim){
  const v = new Float64Array(dim);
  for (const w of String(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter(x => x.length > 2)){ const h = createHash('md5').update(w.slice(0, 6)).digest(); v[h.readUInt16BE(0) % dim] += 1; v[h.readUInt16BE(2) % dim] += 0.5; }
  return Array.from(v);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function geminiEmbed(texts){
  if (process.env.KENNIS_EMBED_MOCK === '1' && !process.env.GEMINI_API_BASE) return texts.map(t => mockVec(t, GEMINI_DIM));
  const out = [];
  for (let i = 0; i < texts.length; i += GEMINI_BATCH){
    const part = texts.slice(i, i + GEMINI_BATCH), body = { requests: part.map(t => ({ model: 'models/' + GEMINI_MODEL, content: { parts: [{ text: t.slice(0, 6000) }] }, taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: GEMINI_DIM })) };
    let ok = false, last = '';
    for (let a = 0; a < 6 && !ok; a++){
      try {
        const r = await fetch(`${GEMINI_BASE}/v1beta/models/${GEMINI_MODEL}:batchEmbedContents`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY || '' }, body: JSON.stringify(body) });
        if (r.ok){ const j = await r.json(); if (!j.embeddings || j.embeddings.length !== part.length) throw new Error('onverwacht antwoord'); j.embeddings.forEach(e => out.push(e.values)); ok = true; }
        else { last = `HTTP ${r.status} ${(await r.text()).slice(0, 160).replace(/\s+/g, ' ')}`; if (r.status === 400 || r.status === 403) break; await sleep(GSCALE * r.status === 429 ? 65000 : 2000 * (a + 1) ** 2); }   // 429: de gratis laag telt per minuut, dus een volle minuut wachten
      } catch (e){ last = String(e.message || e); await sleep(GSCALE * 2000 * (a + 1)); }
    }
    if (!ok){ out.err = 'Gemini-vectoren mislukt: ' + last; return out; }   // wat al gelukt is blijft bewaard (de volgende run vult de rest aan)
    if (i + GEMINI_BATCH < texts.length) await sleep(GSCALE * 2000);   // gratis sleutels hebben een snelheidslimiet
  }
  return out;
}
let localExtractor = null;
async function localEmbed(texts){
  if (process.env.KENNIS_EMBED_MOCK === '1') return texts.map(t => mockVec('p ' + t, LOCAL_DIM));
  if (!localExtractor){ const { pipeline } = await import('@huggingface/transformers'); localExtractor = await pipeline('feature-extraction', LOCAL_MODEL, { dtype: 'q8' }); }
  const out = [];
  for (let i = 0; i < texts.length; i += 8){
    const t = await localExtractor(texts.slice(i, i + 8).map(x => 'passage: ' + x), { pooling: 'mean', normalize: true });
    const rows = t.tolist(); rows.forEach(r => out.push(r));
  }
  return out;
}
async function addVectors(chunks, prev){
  const wantG = !!process.env.GEMINI_API_KEY || (process.env.KENNIS_EMBED_MOCK === '1' && process.env.KENNIS_EMBED_G !== '0'), wantL = process.env.KENNIS_LOCAL === '1';
  const vec = {};
  const old = new Map();   // hergebruik uit de vorige index (zelfde tekst, zelfde model en afmeting)
  if (prev && prev.vec && Array.isArray(prev.chunks)) prev.chunks.forEach(c => old.set(sha(c.t), c));
  for (const [key, want, model, dim, fn] of [['g', wantG, GEMINI_MODEL, GEMINI_DIM, geminiEmbed], ['l', wantL, LOCAL_MODEL, LOCAL_DIM, localEmbed]]){
    if (!want) continue;
    const same = prev && prev.vec && prev.vec[key === 'g' ? 'gemini' : 'local'] && prev.vec[key === 'g' ? 'gemini' : 'local'].model === model && prev.vec[key === 'g' ? 'gemini' : 'local'].dim === dim;
    const todo = [];
    chunks.forEach((c, i) => { const o = same ? old.get(sha(c.t)) : null; if (o && o[key]) c[key] = o[key]; else todo.push(i); });
    console.log(`${model}: ${chunks.length - todo.length} stukjes hergebruikt, ${todo.length} nieuw te berekenen.`);
    try {
      if (todo.length){
        const vs = await fn(todo.map(i => chunks[i].t));
        todo.forEach((i, k) => { if (vs[k]) chunks[i][key] = toB64(vs[k]); });
        if (vs.err){
          if (!vs.length) throw new Error(vs.err);
          warn(`${model}: ${vs.length} van ${todo.length} nieuwe stukjes gelukt (${vs.err.slice(0, 120)}). Start de workflow later opnieuw: het afgewerkte deel wordt hergebruikt, de rest zoekt intussen op woorden.`);
        }
      }
      vec[key === 'g' ? 'gemini' : 'local'] = { model, dim };
    } catch (e){ warn(`${model}: ${String(e.message || e).split('\n')[0]}. De index krijgt hiervoor geen vectoren, de app zoekt dan op woorden.`); chunks.forEach(c => { delete c[key]; }); }
  }
  return vec;
}

const info = (() => { try { return JSON.parse(readFileSync(join(SRC, '_info.json'), 'utf8')); } catch { return {}; } })();
const files = existsSync(SRC) ? readdirSync(SRC).filter(f => !f.startsWith('.') && !f.startsWith('_') && statSync(join(SRC, f)).isFile()).sort((a, b) => a.localeCompare(b, 'en')) : [];
const docs = [], chunks = [];
for (const f of files){
  let pages;
  try { pages = extract(join(SRC, f)); } catch (e){ warn(`${f}: lezen mislukt (${String(e.message || e).split('\n')[0]})`); continue; }
  if (!pages){ console.log(`${f}: type overgeslagen`); continue; }
  const d = docs.length, before = chunks.length;
  let chars = 0, all = '';
  for (const pg of pages){
    const paras = clean(pg.text); chars += paras.join('').length; if (all.length < 20000) all += ' ' + paras.join(' ');
    chunkParagraphs(paras).forEach(t => chunks.push({ d, p: pg.page, t }));
  }
  if (pages.length && chars < 40 * pages.length) warn(`${f}: bijna geen tekst gevonden (${chars} tekens op ${pages.length} pagina's). Is dit een gescande brochure? Die kan deze cracker niet lezen (OCR nodig).`);
  if (chunks.length === before){ docs.push(null); continue; }
  const i = info[f] || {};
  docs.push({ title: i.titel || i.title || f.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' '), file: f, lang: i.taal || i.lang || guessLang(all), url: i.url || '', license: i.licentie || i.license || '', pages: pages.length });
}
// Documenten zonder tekst eruit; stukjes krijgen een nieuw documentnummer. De volgorde van de stukjes blijft: per document, per pagina (de app gebruikt de buren).
const keep = docs.map((d, i) => d ? i : -1), remap = new Map(); let n = 0;
keep.forEach(i => { if (i >= 0) remap.set(i, n++); });
const outDocs = docs.filter(Boolean), outChunks = chunks.map(c => ({ d: remap.get(c.d), p: c.p, t: c.t }));
let prev = null; try { prev = JSON.parse(readFileSync(OUT, 'utf8')); } catch {}
const vec = outChunks.length ? await addVectors(outChunks, prev) : {};
const result = { version: Object.keys(vec).length ? 2 : 1, built: new Date().toISOString(), docs: outDocs, chunks: outChunks, warnings };
if (Object.keys(vec).length) result.vec = vec;
const same = (a, b) => a && JSON.stringify({ ...a, built: 0 }) === JSON.stringify({ ...b, built: 0 });
if (same(prev, result)) console.log('Geen wijzigingen in de index.');
else writeFileSync(OUT, JSON.stringify(result));   // niet netjes ingesprongen: kleiner om te downloaden
const kb = Math.round(Buffer.byteLength(JSON.stringify(result)) / 1024);
console.log(`${outDocs.length} documenten, ${outChunks.length} stukjes, ${Object.keys(vec).join(' + ') || 'geen vectoren'}, ${kb} kB, ${warnings.length} waarschuwing(en).`);
if (kb > 12000) warn(`index.json is ${kb} kB: groot voor een telefoon. Splits de brochures of laat minder belangrijke weg.`);
