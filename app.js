/* app.js
   Lector PDF móvil + TTS + highlights + persistencia IndexedDB (IDB wrapper simple)
   Requisitos: pdf.js (cargado desde CDN)
*/

/* =============== CONFIG =============== */
const DB_NAME = 'pdf-reader-db';
const DB_STORE = 'documents';
const PDFJS = window['pdfjsLib'];
PDFJS.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.9.179/pdf.worker.min.js';

/* =============== SIMPLE IDB WRAPPER =============== */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        const st = db.createObjectStore(DB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbPut(obj) {
  const db = await openDb();
  return new Promise((res, rej) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(obj);
    tx.oncomplete = ()=>res(true);
    tx.onerror = ()=>rej(tx.error);
  });
}
async function idbGet(id) {
  const db = await openDb();
  return new Promise((res, rej) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const r = tx.objectStore(DB_STORE).get(id);
    r.onsuccess = ()=>res(r.result);
    r.onerror = ()=>rej(r.error);
  });
}

/* =============== UI Refs =============== */
const fileInput = document.getElementById('fileInput');
const openPdfBtn = document.getElementById('openPdfBtn');
const viewerContainer = document.getElementById('viewerContainer');
const textLayerContainer = document.getElementById('textLayerContainer');
const playPauseBtn = document.getElementById('playPauseBtn');
const toggleTtsBtn = document.getElementById('toggleTtsBtn');
const nowReading = document.getElementById('nowReading');
const selectionMenu = document.getElementById('selectionMenu');
const lookupBtn = document.getElementById('lookupBtn');
const highlightBtn = document.getElementById('highlightBtn');
const bookmarkBtn = document.getElementById('bookmarkBtn');
const voiceRate = document.getElementById('voiceRate');
const prevBtn = document.getElementById('prevBtn');
const nextBtn = document.getElementById('nextBtn');

/* =============== App state =============== */
let pdfDoc = null;
let currentFileId = null; // id for idb
let docMeta = null; // stored metadata + highlights + bookmarks {id, name, fileBlob, highlights:[], bookmarks:[], position:{page, offset}}
let renderedPages = {}; // pageNum -> {canvas, textLayer}
let isReading = false;
let utteranceQueue = []; // queue of sentences to read
let currentUtteranceIndex = 0;
let synth = window.speechSynthesis;
let currentUtterance = null;

/* =============== Utilities =============== */
function uid(prefix='id_'){return prefix + Math.random().toString(36).slice(2,9)}
function sanitizeText(t){ return (t||'').replace(/\s+/g,' ').trim(); }

/* =============== Load / Open PDF =============== */
openPdfBtn.addEventListener('click', ()=>fileInput.click());

fileInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  await openPdfFile(file);
  fileInput.value = '';
});

async function openPdfFile(file) {
  // create id and store blob in IndexedDB
  const id = uid('pdf_');
  const blob = file;
  const meta = {
    id,
    name: file.name,
    addedAt: Date.now(),
    blobRef: true, // we'll store blob separately via FileReader in put
    highlights: [], // {page, text, id, color}
    bookmarks: [],  // {page, name}
    position: { page: 1, offset: 0 }
  };
  // Put in idb with blob as ArrayBuffer to be safe
  const ab = await file.arrayBuffer();
  meta.blob = ab;
  await idbPut(meta);
  // open it
  currentFileId = id;
  docMeta = meta;
  await loadPdfFromMeta(meta);
  // save meta without blob to keep smaller next time
  const metaCopy = {...meta};
  delete metaCopy.blob;
  await idbPut(metaCopy);
}

async function loadPdfFromMeta(meta) {
  viewerContainer.innerHTML = ''; textLayerContainer.innerHTML = ''; renderedPages = {};
  // recreate blob
  const arr = meta.blob;
  const blob = new Blob([arr], {type:'application/pdf'});
  const url = URL.createObjectURL(blob);
  pdfDoc = await PDFJS.getDocument({url}).promise;
  // render first N pages incrementally
  const total = pdfDoc.numPages;
  for (let p=1;p<=total;p++){
    await renderPage(p);
  }
  // scroll to saved position
  setTimeout(()=> {
    scrollToPage(meta.position?.page || 1);
  }, 200);
  nowReading.textContent = `PDF: ${meta.name} • ${total} páginas`;
}

/* =============== Page render (canvas + textLayer) =============== */
async function renderPage(pageNum) {
  if (!pdfDoc) return;
  if (renderedPages[pageNum]) return renderedPages[pageNum];
  const page = await pdfDoc.getPage(pageNum);
  const viewport = page.getViewport({scale: 1.5});
  const canvas = document.createElement('canvas');
  canvas.className = 'pageCanvas';
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  canvas.style.width = (viewport.width*0.6) + 'px'; // scale visual width to fit phone nicely
  canvas.style.height = (viewport.height*0.6) + 'px';

  const ctx = canvas.getContext('2d');
  const renderTask = page.render({canvasContext: ctx, viewport});
  await renderTask.promise;

  // text content
  const textContent = await page.getTextContent();
  const textLayer = document.createElement('div');
  textLayer.className = 'textLayer';
  // build spans for text items
  textContent.items.forEach((item, idx) => {
    const span = document.createElement('span');
    span.textContent = item.str;
    span.dataset.page = pageNum;
    span.dataset.idx = idx;
    span.style.display = 'inline';
    span.style.pointerEvents = 'auto';
    // attach mouseup/touchend for selection
    span.addEventListener('mouseup', handleSpanMouseUp);
    span.addEventListener('touchend', handleSpanMouseUp);
    textLayer.appendChild(span);
  });

  // append to containers
  const pageWrapper = document.createElement('div');
  pageWrapper.className = 'page-wrapper';
  pageWrapper.style.position = 'relative';
  pageWrapper.appendChild(canvas);
  pageWrapper.appendChild(textLayer);

  viewerContainer.appendChild(pageWrapper);
  textLayerContainer.appendChild(textLayer);

  // apply saved highlights for this page
  applyHighlightsForPage(pageNum);

  renderedPages[pageNum] = { canvas, textLayer, page };
  return renderedPages[pageNum];
}

/* =============== Highlights / Bookmarking =============== */
function getDocMetaSync(){
  if (!docMeta) docMeta = { id: currentFileId, highlights:[], bookmarks:[], position:{page:1, offset:0} };
  if (!docMeta.highlights) docMeta.highlights = [];
  if (!docMeta.bookmarks) docMeta.bookmarks = [];
  return docMeta;
}
function saveDocMeta() {
  // Do not store full blob here (already saved)
  const m = getDocMetaSync();
  const copy = {...m};
  delete copy.blob;
  return idbPut(copy);
}

function applyHighlightsForPage(pageNum) {
  const m = getDocMetaSync();
  const pageHigh = (m.highlights || []).filter(h => h.page === pageNum);
  if (!renderedPages[pageNum]) return;
  const { textLayer } = renderedPages[pageNum];
  // We will search for the text snippet and wrap matching spans
  pageHigh.forEach(h => {
    highlightSnippetOnPage(pageNum, h.text, h.id);
  });
}

function highlightSnippetOnPage(pageNum, snippet, highlightId) {
  if (!renderedPages[pageNum]) return;
  const tl = renderedPages[pageNum].textLayer;
  const spans = Array.from(tl.querySelectorAll('span'));
  const fullText = spans.map(s => s.textContent).join('');
  const index = fullText.toLowerCase().indexOf(snippet.toLowerCase());
  if (index === -1) {
    // fallback: try to highlight first occurrence of any word
    const words = snippet.split(/\s+/).filter(Boolean);
    for (const w of words) {
      const idx = fullText.toLowerCase().indexOf(w.toLowerCase());
      if (idx !== -1) {
        wrapCharsInSpans(spans, idx, idx + w.length, highlightId); break;
      }
    }
    return;
  }
  wrapCharsInSpans(spans, index, index + snippet.length, highlightId);
}

function wrapCharsInSpans(spans, startCharIndex, endCharIndex, highlightId) {
  // spans are sequential fragments; we need to wrap text from startCharIndex to endCharIndex
  let cur = 0;
  for (const s of spans) {
    const len = s.textContent.length;
    const spanStart = cur;
    const spanEnd = cur + len;
    cur += len;
    if (spanEnd <= startCharIndex || spanStart >= endCharIndex) continue;
    // overlap exists
    const localStart = Math.max(0, startCharIndex - spanStart);
    const localEnd = Math.min(len, endCharIndex - spanStart);
    const text = s.textContent;
    const before = text.slice(0, localStart);
    const mid = text.slice(localStart, localEnd);
    const after = text.slice(localEnd);
    const frag = document.createDocumentFragment();
    if (before) frag.appendChild(document.createTextNode(before));
    const mark = document.createElement('span');
    mark.className = 'highlight';
    mark.dataset.hid = highlightId || uid('h_');
    mark.textContent = mid;
    frag.appendChild(mark);
    if (after) frag.appendChild(document.createTextNode(after));
    s.replaceWith(frag);
  }
}

/* create highlight from selection */
function createHighlightFromSelection(pageNum, selectedText) {
  const id = uid('h_');
  const m = getDocMetaSync();
  m.highlights = m.highlights || [];
  m.highlights.push({ id, page: pageNum, text: sanitizeText(selectedText), createdAt: Date.now() });
  saveDocMeta();
  applyHighlightsForPage(pageNum);
}

/* =============== Selection handling =============== */
let lastSelectedText = '';
function handleSpanMouseUp(e) {
  e.stopPropagation();
  // Delay to let selection populate
  setTimeout(() => {
    const sel = window.getSelection();
    const txt = sel.toString().trim();
    if (txt) {
      lastSelectedText = txt;
      // place menu near selection
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      showSelectionMenu(rect);
    } else {
      hideSelectionMenu();
    }
  }, 1);
}

function showSelectionMenu(rect) {
  selectionMenu.style.left = (rect.left + window.scrollX) + 'px';
  selectionMenu.style.top = (rect.top + window.scrollY - 46) + 'px';
  selectionMenu.classList.remove('hidden');
}
function hideSelectionMenu(){ selectionMenu.classList.add('hidden'); }

/* menu actions */
document.getElementById('lookupBtn').addEventListener('click', () => {
  hideSelectionMenu();
  if (!lastSelectedText) return;
  const q = encodeURIComponent(lastSelectedText);
  window.open(`https://www.google.com/search?q=define+${q}`, '_blank');
});
document.getElementById('highlightBtn').addEventListener('click', () => {
  hideSelectionMenu();
  if (!lastSelectedText) return;
  // find current page by locating active textLayer under selection
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const node = sel.anchorNode;
  const span = node.nodeType === 3 ? node.parentElement : node;
  const page = span?.dataset?.page ? Number(span.dataset.page) : 1;
  createHighlightFromSelection(page, lastSelectedText);
  window.getSelection().removeAllRanges();
});
document.getElementById('bookmarkBtn').addEventListener('click', () => {
  hideSelectionMenu();
  const sel = window.getSelection();
  const node = sel.anchorNode;
  const span = node.nodeType === 3 ? node.parentElement : node;
  const page = span?.dataset?.page ? Number(span.dataset.page) : 1;
  const m = getDocMetaSync();
  const name = prompt('Nombre del marcador (opcional)') || `Página ${page}`;
  m.bookmarks = m.bookmarks || [];
  m.bookmarks.push({ id: uid('bm_'), page, name, createdAt: Date.now()});
  saveDocMeta();
  alert('Marcador guardado');
  window.getSelection().removeAllRanges();
});

/* =============== TTS reading flow =============== */
toggleTtsBtn.addEventListener('click', () => {
  // toggle available voices
  if (!synth) return alert('Text-to-Speech no soportado en este navegador');
  const voices = synth.getVoices();
  if (!voices.length) {
    // some browsers populate asynchronously
    synth.onvoiceschanged = ()=>alert('Voces disponibles'); 
  }
  alert('TTS activado: usa ▶ para reproducir/pausar. Ajusta velocidad con el slider.');
});

playPauseBtn.addEventListener('click', async () => {
  if (isReading) {
    stopReading();
  } else {
    startReadingFromCurrentPosition();
  }
});

prevBtn.addEventListener('click', ()=>{ jumpPage(-1); });
nextBtn.addEventListener('click', ()=>{ jumpPage(1); });

function jumpPage(delta) {
  const m = getDocMetaSync();
  m.position.page = Math.max(1, Math.min((pdfDoc?.numPages||1), (m.position.page||1) + delta));
  saveDocMeta();
  scrollToPage(m.position.page);
}

function startReadingFromCurrentPosition() {
  if (!pdfDoc) return alert('Abre un PDF primero');
  const m = getDocMetaSync();
  const startPage = m.position.page || 1;
  prepareUtterancesFromPage(startPage).then(() => {
    isReading = true; currentUtteranceIndex = 0;
    playNextUtterance();
    playPauseBtn.textContent = '⏸';
  });
}

function stopReading() {
  isReading = false;
  playPauseBtn.textContent = '▶';
  if (currentUtterance) {
    synth.cancel();
    currentUtterance = null;
  }
}

/* prepare utterance queue: extract text per page from page.textContent */
async function prepareUtterancesFromPage(pageNum) {
  utteranceQueue = [];
  for (let p = pageNum; p <= pdfDoc.numPages; p++) {
    const pObj = await pdfDoc.getPage(p);
    const tx = await pObj.getTextContent();
    const txt = tx.items.map(i => i.str).join(' ').replace(/\s+/g,' ').trim();
    if (txt) {
      // break into sentences for better highlighting control
      const sentences = txt.match(/[^\.!\?]+[\.!\?]*/g) || [txt];
      sentences.forEach(s => utteranceQueue.push({page:p, text: sanitizeText(s)}));
    }
  }
}

/* play next utterance in queue */
function playNextUtterance() {
  if (!isReading) return;
  if (currentUtteranceIndex >= utteranceQueue.length) {
    stopReading();
    return;
  }
  const item = utteranceQueue[currentUtteranceIndex];
  // highlight item.page & item.text
  scrollToPage(item.page);
  highlightCurrentSentence(item.page, item.text);
  // create utterance
  const u = new SpeechSynthesisUtterance(item.text);
  u.rate = Number(voiceRate.value) || 1;
  u.onend = () => {
    // save reading position (page)
    const m = getDocMetaSync();
    m.position.page = item.page;
    saveDocMeta();
    currentUtteranceIndex++;
    setTimeout(()=>playNextUtterance(), 100);
  };
  u.onerror = (e) => {
    console.error('TTS error', e);
    currentUtteranceIndex++;
    setTimeout(()=>playNextUtterance(), 200);
  };
  currentUtterance = u;
  synth.speak(u);
}

/* highlightCurrentSentence: clear previous 'current-read' marks and add highlight */
function highlightCurrentSentence(pageNum, sentence) {
  // remove previous reading highlights (class 'reading')
  document.querySelectorAll('.reading').forEach(el => el.classList.remove('reading'));
  // attempt to find and wrap the sentence on the page
  highlightSnippetOnPage(pageNum, sentence, 'reading_' + uid());
  // add .reading class to last inserted highlight(s)
  document.querySelectorAll(`span.highlight[data-hid^="reading_"]`).forEach(el => el.classList.add('reading'));
  // style reading differently
  document.querySelectorAll('.reading').forEach(el => {
    el.style.background = 'rgba(59,130,246,0.45)';
  });
}

/* =============== Scrolling / position =============== */
function scrollToPage(pageNum) {
  const pages = Array.from(viewerContainer.querySelectorAll('.page-wrapper'));
  const wrapper = pages[pageNum - 1];
  if (wrapper) {
    wrapper.scrollIntoView({behavior:'smooth', block:'center'});
    const m = getDocMetaSync();
    m.position.page = pageNum; saveDocMeta();
  }
}

/* =============== Load existing docs on init =============== */
(async function init(){
  // try to load last opened document
  const db = await openDb();
  const tx = db.transaction(DB_STORE,'readonly');
  const store = tx.objectStore(DB_STORE);
  const req = store.getAll();
  req.onsuccess = async () => {
    const all = req.result || [];
    if (all.length) {
      // open the last one by default
      const last = all[all.length - 1];
      // if only metadata stored (no blob), we need to fetch blob later - for now assume blob present
      if (last.blob) {
        currentFileId = last.id;
        docMeta = last;
        await loadPdfFromMeta(last);
      }
    }
  };
})();

/* beforeunload: stop speech */
window.addEventListener('beforeunload', ()=>{ if (synth) synth.cancel(); });

/* prevent selection menu on outside click */
document.addEventListener('touchstart', (e) => {
  if (!selectionMenu.contains(e.target)) hideSelectionMenu();
});
document.addEventListener('click', (e)=>{ if (!selectionMenu.contains(e.target)) hideSelectionMenu(); });

/* helper: find element for lookup btn & highlight btn refs */
window.lookupBtn = document.getElementById('lookupBtn');
window.highlightBtn = document.getElementById('highlightBtn');
window.bookmarkBtn = document.getElementById('bookmarkBtn');
