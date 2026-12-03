const { JSDOM } = require('jsdom');
const { Readability } = require('@mozilla/readability');

const MAX_TEXT_LENGTH = 12000; // must fit into the LLM context (see NUM_CTX in ollama.js)

/** Recursively searches a JSON-LD value for an object whose @type includes "Recipe". */
function findRecipeNode(node) {
  if (!node || typeof node !== 'object') return null;

  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findRecipeNode(item);
      if (found) return found;
    }
    return null;
  }

  const type = node['@type'];
  const types = Array.isArray(type) ? type : [type];
  if (types.some(t => typeof t === 'string' && t.toLowerCase().includes('recipe'))) {
    return node;
  }

  // Common containers: @graph, itemListElement, etc.
  for (const key of ['@graph', 'itemListElement']) {
    if (node[key]) {
      const found = findRecipeNode(node[key]);
      if (found) return found;
    }
  }

  return null;
}

/** Strips HTML tags/entities that some sites leave in their JSON-LD strings. */
function cleanText(s) {
  if (!/[<&]/.test(s)) return s.trim();
  const doc = new JSDOM(`<body>${s.replace(/<\/(p|li|div)>|<br\s*\/?>/gi, '$&\n')}</body>`).window.document;
  return doc.body.textContent.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

/** Normalizes schema.org text-or-object fields (e.g. HowToStep) into a plain string. */
function toText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) return value.map(toText).filter(Boolean).join(' ');
  if (typeof value === 'object') return toText(value.text || value.name || '');
  return cleanText(String(value));
}

/**
 * Flattens recipeInstructions into single steps. Handles a plain string (split
 * into lines), HowToStep lists and HowToSection groups. Sections used to be
 * reduced to their title, which left the real steps out.
 */
function toSteps(instructions) {
  if (instructions == null) return [];
  if (typeof instructions === 'string') {
    return cleanText(instructions).split(/\n+/).map(l => l.replace(/^\s*(\d+[.)]|[-•*])\s*/, '').trim()).filter(Boolean);
  }
  if (Array.isArray(instructions)) return instructions.flatMap(toSteps);
  if (typeof instructions === 'object') {
    if (instructions.itemListElement) return toSteps(instructions.itemListElement);
    const t = toText(instructions.text || instructions.name || '');
    return t ? [t] : [];
  }
  return [];
}

/** Extracts schema.org Recipe JSON-LD data from HTML: { text, steps }. */
function extractStructuredRecipe(html) {
  const dom = new JSDOM(html);
  const scripts = [...dom.window.document.querySelectorAll('script[type="application/ld+json"]')];

  for (const script of scripts) {
    let data;
    try {
      data = JSON.parse(script.textContent || '');
    } catch {
      continue;
    }

    const recipe = findRecipeNode(data);
    if (!recipe) continue;

    const name = toText(recipe.name);
    const description = toText(recipe.description);

    const ingredients = recipe.recipeIngredient || recipe.ingredients || [];
    const ingredientLines = (Array.isArray(ingredients) ? ingredients : [ingredients])
      .map(toText).filter(Boolean);

    const stepLines = toSteps(recipe.recipeInstructions);

    if (!ingredientLines.length && !stepLines.length) continue;

    const parts = [];
    if (name) parts.push(`Titel: ${name}`);
    if (description) parts.push(`Beschreibung: ${description.slice(0, 500)}`);
    if (ingredientLines.length) parts.push(`Zutaten:\n${ingredientLines.map(l => `- ${l}`).join('\n')}`);
    if (stepLines.length) parts.push(`Zubereitung:\n${stepLines.map((l, i) => `${i + 1}. ${l}`).join('\n')}`);

    return { text: parts.join('\n\n').slice(0, MAX_TEXT_LENGTH), steps: stepLines };
  }

  return null;
}

/** Falls back to extracting the main readable article text from the page. */
function extractReadableText(html, url) {
  const dom = new JSDOM(html, { url });
  const article = new Readability(dom.window.document).parse();
  if (!article?.textContent) return null;
  return article.textContent.trim().replace(/\n{3,}/g, '\n\n').slice(0, MAX_TEXT_LENGTH);
}

/**
 * Extracts a plain-text representation of a recipe from an HTML page.
 * Prefers structured schema.org Recipe JSON-LD data; falls back to Readability
 * article-text extraction. Returns null if no usable content could be found.
 */
function extractRecipe(html, url) {
  const structured = extractStructuredRecipe(html);
  if (structured) return structured;
  const text = extractReadableText(html, url);
  return text ? { text, steps: [] } : null;
}

function extractRecipeText(html, url) {
  return extractRecipe(html, url)?.text ?? null;
}

module.exports = { extractRecipeText, extractRecipe };
