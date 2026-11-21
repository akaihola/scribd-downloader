// Link parsing, file naming and bulk planning.
//
// Port of the Python downloader's URL helpers (is_scribd_host,
// parse_scribd_url, redact_url, sanitize_filename, get_base_name_from_url,
// parse_formats, read_links_from_text, plan_downloads).

// Same order as SUPPORTED_FORMATS in scribd-downloader.py.
const FORMATS = ['pdf', 'txt', 'docx'];

// Same character class as UNSAFE_FILENAME_CHARS.
const UNSAFE_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;

const EMBED_BASE = 'https://www.scribd.com/embeds';

// ---------------------------------------------------------------- parsing

/** Parse a URL that may be missing its scheme. Returns null when invalid. */
function parseUrl(value) {
  let text = String(value == null ? '' : value).trim();
  if (!text) return null;
  if (!text.includes('://')) text = `https://${text}`;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** True only for scribd.com and its real subdomains. */
function isScribdHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  return host === 'scribd.com' || host.endsWith('.scribd.com');
}

/** decodeURIComponent, but a malformed escape leaves the text as is. */
function decodeValue(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Percent-encode like Python's quote(value, safe=''). */
function quoteValue(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Parse a Scribd document link.
 *
 * Accepts any scribd.com subdomain, http or https, a missing scheme, a
 * missing title slug, the legacy /doc/ path and /embeds/ links. Returns
 * { docId, slug, secretPassword, embedUrl } or null.
 */
export function parseScribdUrl(url) {
  const parsed = parseUrl(url);
  if (!parsed) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!isScribdHost(parsed.hostname)) return null;

  const match = /^\/(?:document|doc|embeds)\/(\d+)(?:\/([^/?#]*))?/.exec(parsed.pathname);
  if (!match) return null;

  const docId = match[1];
  let slug = decodeValue(match[2] || '');
  // /embeds/<id>/content is the embed URL itself, not a title.
  if (slug === 'content') slug = '';

  const secretPassword = parsed.searchParams.get('secret_password') || null;

  let embedUrl = `${EMBED_BASE}/${docId}/content`;
  if (secretPassword) embedUrl += `?secret_password=${quoteValue(secretPassword)}`;

  return { docId, slug, secretPassword, embedUrl };
}

// ---------------------------------------------------------------- naming

/** Make a string safe to use as a filename on Windows, macOS and Linux. */
export function sanitizeFilename(name, fallback = 'scribd_document') {
  const cleaned = String(name == null ? '' : name)
    .replace(UNSAFE_FILENAME_CHARS, '_')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  return cleaned || fallback;
}

/** Output base name (no extension) for a Scribd link. */
export function baseNameFromUrl(url) {
  const info = parseScribdUrl(url);
  if (info) return sanitizeFilename(info.slug || info.docId);

  const parsed = parseUrl(url);
  const path = parsed ? parsed.pathname.replace(/\/+$/, '') : '';
  const lastSegment = path ? path.slice(path.lastIndexOf('/') + 1) : '';
  return sanitizeFilename(decodeValue(lastSegment));
}

/** Hide secret query values (e.g. secret_password) before showing a URL. */
export function redactUrl(url) {
  return String(url == null ? '' : url).replace(/(secret_password=)[^&#]*/g, '$1REDACTED');
}

// ---------------------------------------------------------------- bulk

/** Parse a list of chosen formats into a de-duplicated, ordered array. */
export function normalizeFormats(value) {
  const requested = (Array.isArray(value) ? value : [])
    .map((part) => String(part).trim().toLowerCase())
    .filter(Boolean);

  if (requested.includes('all')) return [...FORMATS];

  const chosen = FORMATS.filter((format) => requested.includes(format));
  return chosen.length ? chosen : ['pdf'];
}

/** Split text into link candidates: whitespace separated, '#' comments ignored. */
export function readLinksFromText(text) {
  const links = [];
  for (const line of String(text == null ? '' : text).split(/\r\n|\r|\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    links.push(...trimmed.split(/\s+/));
  }
  return links;
}

/**
 * Validate links, drop duplicates and give every document a unique name.
 *
 * `ids` are document ids already downloading and `names` are the base names
 * they reserved. Returns { jobs, invalid, duplicates }; each job is
 * { url, info, baseName }.
 */
export function planDownloads(urls, { ids, names } = {}) {
  const jobs = [];
  const invalid = [];
  const duplicates = [];
  const seenIds = new Set(ids || []);
  const usedNames = new Set([...(names || [])].map((name) => String(name).toLowerCase()));

  for (const url of urls || []) {
    const info = parseScribdUrl(url);
    if (!info) {
      invalid.push(url);
      continue;
    }

    if (seenIds.has(info.docId)) {
      duplicates.push(url);
      continue;
    }
    seenIds.add(info.docId);

    let baseName = baseNameFromUrl(url);
    if (usedNames.has(baseName.toLowerCase())) baseName = `${baseName}-${info.docId}`;
    usedNames.add(baseName.toLowerCase());

    jobs.push({ url, info, baseName });
  }

  return { jobs, invalid, duplicates };
}
