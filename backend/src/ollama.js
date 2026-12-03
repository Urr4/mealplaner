let _db = null;

function getDb() {
  if (!_db) _db = require('./db');
  return _db;
}

function getSetting(key, fallback) {
  try {
    const row = getDb().query(`SELECT value FROM settings WHERE key = ?`, [key]).rows[0];
    return row?.value || fallback;
  } catch { return fallback; }
}

const OLLAMA_BASE = () => getSetting('ollama_url', process.env.OLLAMA_URL || 'http://localhost:11434');
const VISION_MODEL = () => getSetting('ollama_vision_model', process.env.OLLAMA_VISION_MODEL || 'qwen2.5vl:7b');
const TEXT_MODEL = () => getSetting('ollama_text_model', process.env.OLLAMA_TEXT_MODEL || 'llama3.2:3b');

// Ollama's default context is 2048 tokens and silently cuts off the start of
// longer prompts, which dropped the instructions and left the model guessing.
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 8192;

// ── Model status tracking ─────────────────────────────────────────────────────

const modelStatus = {
  downloading: false,
  modelsReady: false,
  error: null,
};

function getStatus() {
  return { ...modelStatus };
}

async function isAvailable() {
  try {
    const { default: fetch } = await import('node-fetch');
    const res = await fetch(`${OLLAMA_BASE()}/api/tags`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function getInstalledModels() {
  try {
    const { default: fetch } = await import('node-fetch');
    const res = await fetch(`${OLLAMA_BASE()}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.models || []).map(m => m.name);
  } catch {
    return [];
  }
}

async function pullModel(modelName) {
  const { default: fetch } = await import('node-fetch');
  console.log(`[ollama] Lade Modell herunter: ${modelName} …`);
  // stream:false waits until the pull is fully complete
  const res = await fetch(`${OLLAMA_BASE()}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelName, stream: false }),
    signal: AbortSignal.timeout(60 * 60 * 1000), // 60 min — large models take time
  });
  if (!res.ok) throw new Error(`Pull fehlgeschlagen (${res.status})`);
  await res.text(); // consume response body
  console.log(`[ollama] Modell bereit: ${modelName}`);
}

/**
 * Checks which required models are installed and downloads any that are
 * missing. Called once at startup, and again whenever the Ollama settings
 * (URL / model names) are changed — so a PC that was off at boot, or a newly
 * selected model, gets picked up without requiring a server restart.
 * Updates modelStatus so the API can expose the progress to the frontend.
 */
async function ensureModels() {
  if (modelStatus.downloading) {
    console.log('[ollama] Modell-Download läuft bereits — überspringe erneuten Start');
    return;
  }

  if (!await isAvailable()) {
    console.log('[ollama] Nicht erreichbar — überspringe Modell-Setup');
    return;
  }

  const needed = [...new Set([VISION_MODEL(), TEXT_MODEL()])];
  const installed = await getInstalledModels();

  // Match by name prefix (e.g. "qwen2.5vl" covers "qwen2.5vl:7b" and "qwen2.5vl:latest")
  const missing = needed.filter(model => {
    const tag = model.includes(':') ? model : `${model}:latest`;
    return !installed.some(i => i === tag || i === model || i.startsWith(model.split(':')[0] + ':'));
  });

  if (missing.length === 0) {
    modelStatus.modelsReady = true;
    console.log(`[ollama] Alle Modelle verfügbar: ${needed.join(', ')}`);
    return;
  }

  console.log(`[ollama] Fehlende Modelle: ${missing.join(', ')} — starte Download …`);
  modelStatus.downloading = true;
  modelStatus.error = null;

  try {
    for (const model of missing) {
      await pullModel(model);
    }
    modelStatus.modelsReady = true;
    console.log('[ollama] Alle Modelle heruntergeladen und bereit');
  } catch (err) {
    modelStatus.error = err.message;
    console.error('[ollama] Fehler beim Herunterladen der Modelle:', err.message);
  } finally {
    modelStatus.downloading = false;
  }
}

// Common German cooking units, used to split a combined "500g" style value
// into a separate quantity ("500") and unit ("g") when the model returns
// them merged into the quantity field instead of the unit field.
const KNOWN_UNITS = [
  'kg', 'g', 'mg', 'l', 'ml', 'cl',
  'el', 'tl', 'msg', 'prise', 'prisen',
  'stück', 'stk', 'stange', 'stangen', 'scheibe', 'scheiben',
  'zehe', 'zehen', 'bund', 'bündel', 'dose', 'dosen', 'glas', 'gläser',
  'packung', 'packungen', 'päckchen', 'pck', 'würfel', 'blatt', 'blätter',
  'zweig', 'zweige',
];

/**
 * Splits a quantity string like "500g" or "1,5 kg" into { quantity, unit }.
 * Returns null if no number+unit split could be detected.
 */
function splitQuantityUnit(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(\d+(?:[.,]\d+)?)\s*([a-zA-ZäöüÄÖÜß]+)$/);
  if (!match) return null;
  const [, quantity, unit] = match;
  if (!KNOWN_UNITS.includes(unit.toLowerCase())) return null;
  return { quantity, unit };
}

/**
 * Ensures each ingredient has quantity/unit properly separated. Some models
 * merge them into the quantity field (e.g. quantity: "500g", unit: "")
 * instead of following the requested format — this repairs that case.
 */
function normalizeIngredients(ingredients) {
  if (!Array.isArray(ingredients)) return ingredients;
  return ingredients.map(ing => {
    if (!ing || typeof ing !== 'object') return ing;
    if (!ing.unit && ing.quantity) {
      const split = splitQuantityUnit(String(ing.quantity));
      if (split) return { ...ing, quantity: split.quantity, unit: split.unit };
    }
    return ing;
  });
}

async function parseRecipeFromImage(base64Image, mimeType) {
  const { default: fetch } = await import('node-fetch');
  const prompt = `Du bist ein Koch-Assistent. Analysiere das Bild und extrahiere das Rezept.
Antworte NUR mit einem gültigen JSON-Objekt in folgendem Format, ohne zusätzlichen Text:
{
  "name": "Name des Rezepts",
  "description": "Kurze Beschreibung (1-2 Sätze)",
  "ingredients": [{"name": "Zutat", "quantity": "Menge", "unit": "Einheit"}],
  "steps": ["Schritt 1", "Schritt 2"]
}
Wichtig für "ingredients": "quantity" enthält NUR die Zahl (z.B. "500"), "unit" enthält NUR die Einheit (z.B. "g"). Trenne Zahl und Einheit immer, schreibe niemals beides zusammen in "quantity" (z.B. NICHT "500g"). Beispiel: {"name": "Mehl", "quantity": "500", "unit": "g"}.`;

  const res = await fetch(`${OLLAMA_BASE()}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: VISION_MODEL(),
      prompt,
      images: [base64Image],
      stream: false,
    }),
    signal: AbortSignal.timeout(120000),
  });

  if (!res.ok) throw new Error(`Ollama Fehler: ${res.status}`);
  const data = await res.json();

  const jsonMatch = data.response.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('Kein gültiges JSON in der Antwort');
  const parsed = JSON.parse(jsonMatch[0]);
  parsed.ingredients = normalizeIngredients(parsed.ingredients);
  return parsed;
}

async function parseRecipeFromText(dictatedText) {
  const { default: fetch } = await import('node-fetch');
  const prompt = `Du bist ein Koch-Assistent. Strukturiere folgendes diktiertes Rezept in ein klares, lesbares Rezept.
Antworte NUR mit einem gültigen JSON-Objekt in folgendem Format, ohne zusätzlichen Text:
{
  "name": "Name des Rezepts",
  "description": "Kurze Beschreibung (1-2 Sätze)",
  "ingredients": [{"name": "Zutat", "quantity": "Menge", "unit": "Einheit"}],
  "steps": ["Schritt 1", "Schritt 2"]
}
Wichtig für "ingredients": "quantity" enthält NUR die Zahl (z.B. "500"), "unit" enthält NUR die Einheit (z.B. "g"). Trenne Zahl und Einheit immer, schreibe niemals beides zusammen in "quantity" (z.B. NICHT "500g"). Beispiel: {"name": "Mehl", "quantity": "500", "unit": "g"}.

Diktierter Text: ${dictatedText}`;

  const res = await fetch(`${OLLAMA_BASE()}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: TEXT_MODEL(),
      prompt,
      stream: false,
    }),
    signal: AbortSignal.timeout(60000),
  });

  if (!res.ok) throw new Error(`Ollama Fehler: ${res.status}`);
  const data = await res.json();

  const jsonMatch = data.response.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('Kein gültiges JSON in der Antwort');
  const parsed = JSON.parse(jsonMatch[0]);
  parsed.ingredients = normalizeIngredients(parsed.ingredients);
  return parsed;
}

async function parseRecipeFromWebpage(plainText, knownSteps = []) {
  const { default: fetch } = await import('node-fetch');
  const prompt = `Du bist ein Koch-Assistent. Dir wird der Inhalt einer Webseite gegeben, die möglicherweise ein Rezept enthält.
Falls du darin ein echtes Rezept (mit Zutaten UND Zubereitungsschritten) erkennen kannst, antworte NUR mit einem gültigen JSON-Objekt in folgendem Format, ohne zusätzlichen Text:
{
  "name": "Name des Rezepts",
  "description": "Kurze Beschreibung (1-2 Sätze)",
  "ingredients": [{"name": "Zutat", "quantity": "Menge", "unit": "Einheit"}],
  "steps": ["Schritt 1", "Schritt 2"]
}
Wichtig für "ingredients": "quantity" enthält NUR die Zahl (z.B. "500"), "unit" enthält NUR die Einheit (z.B. "g"). Trenne Zahl und Einheit immer, schreibe niemals beides zusammen in "quantity" (z.B. NICHT "500g"). Beispiel: {"name": "Mehl", "quantity": "500", "unit": "g"}.

Übernimm die Zubereitungsschritte vollständig und in der Reihenfolge der Seite, jeder Schritt ist ein eigener Eintrag in "steps". Lass keinen Schritt weg und erfinde keine.

Falls du KEIN Rezept (oder keine Zutaten/Zubereitungsschritte) im Text erkennen kannst, antworte NUR mit folgendem JSON-Objekt, ohne zusätzlichen Text:
{"error": "<kurzer, verständlicher Grund auf Deutsch, warum kein Rezept erkannt werden konnte>"}

Seiteninhalt:
${plainText}`;

  const res = await fetch(`${OLLAMA_BASE()}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: TEXT_MODEL(),
      prompt,
      stream: false,
      format: 'json',
      options: { num_ctx: NUM_CTX, temperature: 0 },
    }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) throw new Error(`Ollama Fehler: ${res.status}`);
  const data = await res.json();

  const jsonMatch = data.response.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('Kein gültiges JSON in der Antwort');
  const parsed = JSON.parse(jsonMatch[0]);
  if (parsed.error) throw new Error(parsed.error);
  parsed.ingredients = normalizeIngredients(parsed.ingredients);
  // Steps published by the site are authoritative; the small model tends to
  // shorten, merge or drop them.
  if (knownSteps.length) parsed.steps = knownSteps;
  return parsed;
}

module.exports = { isAvailable, getStatus, ensureModels, parseRecipeFromImage, parseRecipeFromText, parseRecipeFromWebpage };
