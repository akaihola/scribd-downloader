// Image loading for the Word export.
//
// Port of fetch_image_bytes from scribd-downloader.py: data: URLs are decoded
// locally, http(s) images are fetched from scribdassets.com / scribd.com.
// Downloads run several at a time and are cached in memory, because docx.js
// asks for the same image once per page it appears on.

const CONCURRENCY = 6;

/** Decode the payload of a data: URL into raw bytes. */
function decodeDataUrl(src) {
  const comma = src.indexOf(',');
  if (comma < 0) throw new Error('The image data URL is malformed.');

  const header = src.slice(0, comma);
  const payload = src.slice(comma + 1);

  if (/;base64/i.test(header)) {
    const binary = atob(payload.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  // Percent-encoded data URLs carry one byte per %XX escape.
  const bytes = [];
  for (let index = 0; index < payload.length; index += 1) {
    const pair = payload.slice(index + 1, index + 3);
    if (payload[index] === '%' && /^[0-9a-f]{2}$/i.test(pair)) {
      bytes.push(parseInt(pair, 16));
      index += 2;
    } else {
      bytes.push(payload.charCodeAt(index) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

async function download(src) {
  if (src.startsWith('data:')) return decodeDataUrl(src);

  const response = await fetch(src);
  if (!response.ok) throw new Error(`Could not download the image (HTTP ${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Create an image loader for one document.
 *
 * loadImage(src, crop) resolves to { data, crop }; `crop` is returned as it
 * came in, for docx.js to apply. It rejects when the image cannot be had.
 * loadImage.preload(srcs) downloads the given images ahead of time.
 */
export function createImageLoader() {
  /** @type {Map<string, Uint8Array>} */
  const cache = new Map();
  /** @type {Map<string, Promise<Uint8Array>>} */
  const pending = new Map();

  function fetchImage(src) {
    if (typeof src !== 'string' || !src) return Promise.reject(new Error('The image source is missing.'));

    const cached = cache.get(src);
    if (cached) return Promise.resolve(cached);

    const inFlight = pending.get(src);
    if (inFlight) return inFlight;

    const task = download(src)
      .then((data) => {
        cache.set(src, data);
        return data;
      })
      .finally(() => pending.delete(src));

    pending.set(src, task);
    return task;
  }

  async function loadImage(src, crop) {
    const data = await fetchImage(src);
    return { data, crop };
  }

  /** Download each unique src once, several at a time. Failures are left for loadImage to report. */
  loadImage.preload = async function preload(srcs) {
    const unique = [...new Set((srcs || []).filter((src) => typeof src === 'string' && src))].filter(
      (src) => !cache.has(src)
    );

    let next = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, unique.length) }, async () => {
      while (next < unique.length) {
        const src = unique[next];
        next += 1;
        try {
          await fetchImage(src);
        } catch {
          // loadImage throws the same error later, where docx.js counts it.
        }
      }
    });

    await Promise.all(workers);
  };

  return loadImage;
}
