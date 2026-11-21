// Layout engine: turns Scribd's positioned text runs into visual lines,
// paragraphs and ordered page blocks. Port of the layout code in
// scribd-downloader.py so the extension produces the same text as the Python
// downloader.

// Characters that never take a space before / after them when joining runs.
const NO_SPACE_BEFORE = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', '%', '’', '”', "'"]);
const NO_SPACE_AFTER = new Set(['(', '[', '{', '‘', '“', '$']);

// '• item', '- item', '1. item', 'a) item', '(iv) item', ...
const LIST_MARKER = /^\s*(?:[•●▪■‣⁃◦·\-–—*]|\(?(?:\d{1,3}|[a-zA-Z]|[ivxlcdm]{1,6})[.)])\s/;

/** Number of Unicode code points in a string (Python's len()). */
function charLength(text) {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) index += 1;
    count += 1;
  }
  return count;
}

/** Python's round(value, digits) for one decimal: ties go to the even digit. */
function round1(value) {
  const scaled = value * 10;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded;
  if (diff > 0.5) rounded = floor + 1;
  else if (diff < 0.5) rounded = floor;
  else rounded = floor % 2 === 0 ? floor : floor + 1;
  return rounded / 10;
}

function number(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

/** Convert 'rgb(1, 2, 3)' / 'rgba(...)' / '#abc' to 'RRGGBB' (or null). */
export function cssColorToHex(color) {
  const text = String(color || '').trim().toLowerCase();
  let match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(text);
  if (match) {
    return match
      .slice(1, 4)
      .map((part) => Math.min(255, parseInt(part, 10)).toString(16).toUpperCase().padStart(2, '0'))
      .join('');
  }

  match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text);
  if (match) {
    let value = match[1];
    if (value.length === 3) value = value.split('').map((char) => char + char).join('');
    return value.toUpperCase();
  }

  return null;
}

/** True for lines like '• item', '- item', '1. item', 'a) item', '(iv) item'. */
export function startsWithListMarker(text) {
  return LIST_MARKER.test(String(text || ''));
}

/** Width of a text run in px, capped by a generous per-character estimate. */
function estimatedWidth(run) {
  const text = run.text || '';
  const estimate = charLength(text.replace(/\s+$/, '')) * 0.6 * number(run.size);
  const measured = number(run.w);
  if (measured <= 0) return estimate;
  return estimate > 0 ? Math.min(measured, estimate) : measured;
}

/** The path part of a URL or data: URL, without query or fragment. */
function urlPath(src) {
  let text = String(src || '');
  const hash = text.indexOf('#');
  if (hash >= 0) text = text.slice(0, hash);
  const query = text.indexOf('?');
  if (query >= 0) text = text.slice(0, query);
  const scheme = text.indexOf('://');
  if (scheme >= 0) {
    const slash = text.indexOf('/', scheme + 3);
    text = slash >= 0 ? text.slice(slash) : '';
  }
  return text;
}

/** JPEG images have no transparency, so they fully hide what is below. */
function isOpaqueImage(src) {
  const text = String(src || '').toLowerCase();
  if (text.startsWith('data:')) {
    return text.startsWith('data:image/jpeg') || text.startsWith('data:image/jpg');
  }
  return urlPath(text).toLowerCase().endsWith('.jpg') || urlPath(text).toLowerCase().endsWith('.jpeg');
}

function sameStyle(left, right) {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** (font, size px, colour hex, bold, italic, letter spacing px). */
function runStyle(run) {
  const size = number(run.size);
  let spacing = number(run.spacing);
  const text = String(run.text || '');
  // Scribd adds tiny letter-spacing tweaks for kerning, and spacing on
  // one-glyph spans when it positions characters one by one. Only keep real
  // letter-spaced text (e.g. spaced-out headings).
  if (Math.abs(spacing) < 0.04 * size || charLength(text.trim()) < 4) {
    spacing = 0;
  }
  return [
    run.font || '',
    round1(size),
    cssColorToHex(run.color),
    Boolean(run.bold),
    Boolean(run.italic),
    round1(spacing),
  ];
}

/**
 * (original width, width in Word's substitute font) of one line, in px.
 *
 * The original width is measured from the first to the last glyph in the
 * browser. The Word width adds the substitute font's glyph widths and the
 * width of every space between runs. Returns [0, 0] when unknown.
 */
function lineWidths(visibleRuns, segments, tabular) {
  if (tabular || !visibleRuns.length) return [0, 0];
  if (!visibleRuns.every((run) => number(run.vw) > 0 && number(run.fw) > 0)) return [0, 0];

  const left = Math.min(...visibleRuns.map((run) => number(run.vx) || number(run.x)));
  const right = Math.max(...visibleRuns.map((run) => (number(run.vx) || number(run.x)) + number(run.vw)));
  const glyphs = visibleRuns.reduce((total, run) => total + number(run.fw), 0);
  const innerSpaces = visibleRuns.reduce(
    (total, run) => total + (String(run.text || '').replace(/\u00a0/g, ' ').trim().split(' ').length - 1),
    0
  );
  const lineText = segments.map((segment) => segment.text).join('');
  const boundarySpaces = Math.max(0, lineText.split(' ').length - 1 - innerSpaces);
  const spaceWidth = visibleRuns.reduce((total, run) => total + number(run.sw), 0) / visibleRuns.length;
  return [Math.max(0, right - left), glyphs + boundarySpaces * spaceWidth];
}

/**
 * Group positioned text runs into visual lines, left to right.
 *
 * Returns a list of lines: {x, x_end, y, size, tabular, tab_stops, segments,
 * width_original, width_word} where segments are consecutive same-style
 * pieces of text.
 */
export function buildLines(runs) {
  const cleaned = [];
  for (const run of runs || []) {
    let text = String(run.text || '').replace(/\u00a0/g, ' ');
    if (!text) continue;
    const stripped = text.trim();
    if (charLength(stripped) === 1) {
      const code = stripped.codePointAt(0);
      if (code >= 0xe000 && code <= 0xf8ff) {
        // Embedded symbol fonts map bullets (and other dingbats) to the
        // Unicode Private Use Area, which no normal font can show.
        text = text.replace(stripped, '•');
      }
    }
    const size = number(run.size) || 1.0;
    cleaned.push({ ...run, text, size });
  }

  cleaned.sort((left, right) => left.y - right.y || left.x - right.x);

  const grouped = [];
  for (const run of cleaned) {
    if (grouped.length) {
      const group = grouped[grouped.length - 1];
      // Compare with the previous visible run so small glyphs such as bullets
      // (smaller font, lower top) stay on their text's line.
      const tolerance = Math.max(1.5, 0.45 * Math.max(run.size, group.anchor.size));
      if (Math.abs(run.y - group.anchor.y) <= tolerance) {
        group.runs.push(run);
        if (run.text.trim()) group.anchor = run;
        continue;
      }
    }
    grouped.push({ y: run.y, anchor: run, runs: [run] });
  }

  const lines = [];
  for (const group of grouped) {
    const lineRuns = group.runs.slice().sort((left, right) => left.x - right.x);
    const segments = [];
    let previous = null;
    let previousVisible = null;
    const tabStops = [];

    for (const run of lineRuns) {
      let text = run.text;
      if (previous !== null && segments.length) {
        const gap = run.x - (previous.x + number(previous.w));
        const size = Math.min(run.size, previous.size);
        let columnGap = 0;
        let columnSize = size;
        if (previousVisible !== null) {
          columnGap = run.x - (previousVisible.x + estimatedWidth(previousVisible));
          // Use the larger font: a tiny bullet glyph must not turn its normal
          // indent into a "column".
          columnSize = Math.max(run.size, previousVisible.size);
        }
        const before = segments[segments.length - 1].text;
        if (columnGap > 2.5 * columnSize && text.trim()) {
          // Column / tab-stop gap, e.g. "Company      City, State".
          for (let index = segments.length - 1; index >= 0; index -= 1) {
            segments[index].text = segments[index].text.replace(/\s+$/, '');
            if (segments[index].text) break;
          }
          text = `\t${text.replace(/^\s+/, '')}`;
          tabStops.push(run.x);
        } else if (
          before
          && gap > 0.2 * size
          && !text.startsWith(' ')
          && !before.endsWith(' ')
          && !NO_SPACE_BEFORE.has(text[0])
          && !NO_SPACE_AFTER.has(before[before.length - 1])
        ) {
          text = ` ${text}`;
        }
      }

      const style = runStyle(run);
      if (segments.length && sameStyle(segments[segments.length - 1].style, style)) {
        segments[segments.length - 1].text += text;
      } else {
        segments.push({ text, style });
      }
      previous = run;
      if (run.text.trim()) previousVisible = run;
    }

    if (segments.length) {
      segments[0].text = segments[0].text.replace(/^\s+/, '');
      segments[segments.length - 1].text = segments[segments.length - 1].text.replace(/\s+$/, '');
    }
    const kept = segments.filter((segment) => segment.text);
    if (!kept.length || !kept.map((segment) => segment.text).join('').trim()) continue;

    const visible = lineRuns.filter((run) => run.text.trim());
    const used = visible.length ? visible : lineRuns;
    const [widthOriginal, widthWord] = lineWidths(used, kept, tabStops.length > 0);
    lines.push({
      x: Math.min(...used.map((run) => run.x)),
      x_end: Math.max(...used.map((run) => run.x + estimatedWidth(run))),
      y: Math.min(...used.map((run) => run.y)),
      size: Math.max(...used.map((run) => run.size)),
      tabular: tabStops.length > 0,
      tab_stops: tabStops,
      segments: kept,
      width_original: widthOriginal,
      width_word: widthWord,
    });
  }

  return lines;
}

/**
 * Merge consecutive lines into paragraphs using spacing, size and indent.
 *
 * Returns a list of {x, x_wrap, x_end, y, y_end, size, line_count,
 * width_ratio, centered, tab_stops, segments}.
 */
export function buildParagraphs(lines, pageWidth = 0) {
  const paragraphs = [];
  const rightEdge = lines.length ? Math.max(...lines.map((line) => line.x_end)) : 0;
  const lineText = (line) => line.segments.map((segment) => segment.text).join('');

  for (const line of lines) {
    const current = paragraphs.length ? paragraphs[paragraphs.length - 1] : null;
    if (current !== null) {
      const first = current.lines[0];
      const previous = current.lines[current.lines.length - 1];
      const size = Math.max(line.size, previous.size);
      const gap = line.y - previous.y;
      const sameSize = Math.abs(line.size - previous.size) <= 0.15 * size;
      const close = gap > 0 && gap <= 1.8 * size;
      let aligned;
      if (current.list) {
        // Wrapped lines of a list item hang under its text.
        aligned = first.x - size <= line.x && line.x <= first.x + 5 * size;
      } else {
        aligned = Math.abs(line.x - previous.x) <= 1.5 * size;
        // First line of a paragraph is often indented; the next line starts
        // further left.
        if (current.lines.length === 1 && first.x - 5 * size < line.x && line.x < first.x) {
          aligned = true;
        }
      }
      // A line that stops well before the right edge ends its paragraph.
      const left = Math.min(...current.lines.map((entry) => entry.x));
      const previousShort = rightEdge > left && previous.x_end - left < 0.75 * (rightEdge - left);
      let newItem = startsWithListMarker(lineText(line));
      // "Heading: text" items: a bold lead-in after a finished sentence.
      const previousText = lineText(previous).replace(/\s+$/, '');
      const leadIn = Boolean(line.segments[0].style[3])
        && !previous.segments[previous.segments.length - 1].style[3]
        && ['.', '!', '?', ':'].includes(previousText.slice(-1));
      newItem = newItem || leadIn || Boolean(line.tabular) || Boolean(previous.tabular);
      if (sameSize && close && aligned && !previousShort && !newItem) {
        current.lines.push(line);
        continue;
      }
    }

    paragraphs.push({ lines: [line], list: startsWithListMarker(lineText(line)) });
  }

  const result = [];
  for (const paragraph of paragraphs) {
    const paragraphLines = paragraph.lines;
    const segments = [];
    for (let index = 0; index < paragraphLines.length; index += 1) {
      const lineSegments = paragraphLines[index].segments.map((segment) => ({ ...segment }));
      if (index > 0 && segments.length) {
        const joiner = segments[segments.length - 1].text.endsWith('-') ? '' : ' ';
        if (lineSegments.length && sameStyle(lineSegments[0].style, segments[segments.length - 1].style)) {
          segments[segments.length - 1].text += joiner + lineSegments.shift().text;
        } else {
          segments[segments.length - 1].text += joiner;
        }
      }
      segments.push(...lineSegments);
    }

    const tabStops = [];
    for (const line of paragraphLines) tabStops.push(...(line.tab_stops || []));

    let centered = false;
    if (pageWidth > 0 && !tabStops.length) {
      const size = Math.max(...paragraphLines.map((line) => line.size));
      centered = paragraphLines.every(
        (line) => Math.abs((line.x + line.x_end) / 2 - pageWidth / 2) <= 0.04 * pageWidth
          && line.x > 0.12 * pageWidth
      );
      if (paragraphLines.length === 1) {
        // A full-width line is body text, not a centred heading.
        const line = paragraphLines[0];
        centered = centered && line.x_end - line.x < 0.7 * pageWidth;
      } else {
        // Wrapped centred text has ragged left edges; justified or left-aligned
        // text shares one left edge.
        const lefts = paragraphLines.map((line) => line.x);
        const centers = paragraphLines.map((line) => (line.x + line.x_end) / 2);
        centered = centered
          && Math.max(...lefts) - Math.min(...lefts) > 0.5 * size
          && Math.max(...centers) - Math.min(...centers) <= 0.03 * pageWidth;
      }
      centered = centered && !startsWithListMarker(paragraphLines[0].segments.map((s) => s.text).join(''));
    }

    const widthWord = paragraphLines.reduce((total, line) => total + number(line.width_word), 0);
    result.push({
      x: paragraphLines[0].x,
      // Left edge of wrapped lines (for hanging / first-line indents).
      x_wrap: paragraphLines.length > 1
        ? Math.min(...paragraphLines.slice(1).map((line) => line.x))
        : paragraphLines[0].x,
      x_end: Math.max(...paragraphLines.map((line) => line.x_end)),
      y: paragraphLines[0].y,
      y_end: paragraphLines[paragraphLines.length - 1].y + paragraphLines[paragraphLines.length - 1].size,
      size: Math.max(...paragraphLines.map((line) => line.size)),
      line_count: paragraphLines.length,
      // Original text width / width in Word's substitute font; the DOCX
      // condenses characters by this ratio to wrap like the original.
      width_ratio: widthWord > 0
        ? paragraphLines.reduce((total, line) => total + number(line.width_original), 0) / widthWord
        : null,
      centered,
      tab_stops: tabStops,
      segments,
    });
  }

  return result;
}

/**
 * Turn tiny marker images into "•" bullets on the paragraphs they mark.
 *
 * Scribd often draws list bullets as small images cut from a sprite: one dot,
 * or a narrow vertical strip holding the dots of several items. A narrow image
 * just left of a paragraph's first line becomes a bullet.
 *
 * Returns the images that were not used as bullets.
 */
function attachImageBullets(paragraphs, images) {
  const sizes = paragraphs.map((paragraph) => paragraph.size).sort((left, right) => left - right);
  if (!sizes.length) return Array.from(images);
  const bodySize = sizes[Math.floor(sizes.length / 2)];

  const remaining = [];
  for (const image of images) {
    if (!(number(image.w) > 0 && number(image.w) <= 1.5 * bodySize)) {
      remaining.push(image);
      continue;
    }

    const marked = paragraphs.filter(
      (paragraph) => paragraph.x - (image.x + image.w) >= 0
        && paragraph.x - (image.x + image.w) <= 4 * paragraph.size
        && image.y - 0.8 * paragraph.size <= paragraph.y
        && paragraph.y <= image.y + image.h
        && !startsWithListMarker(paragraphText(paragraph))
    );
    if (!marked.length) {
      remaining.push(image);
      continue;
    }

    for (const paragraph of marked) {
      const firstStyle = paragraph.segments[0].style;
      const bulletStyle = [firstStyle[0], firstStyle[1], firstStyle[2], false, false, 0];
      paragraph.segments.unshift({ text: '• ', style: bulletStyle });
      if ((paragraph.line_count ?? 1) === 1) paragraph.x_wrap = paragraph.x;
      paragraph.x = image.x;
      paragraph.list = true;
    }
  }

  return remaining;
}

/**
 * Drop text that the browser does not show because an image covers it.
 *
 * Scribd stacks layers (text z=2, images z=3, text z=4, ...). Edited PDFs often
 * keep the old text in a lower layer under an opaque white patch, with the new
 * text in a higher layer, which would otherwise come out twice
 * ("City, State (or Remote) City, State"). Full-page scans are left alone so
 * their OCR text layer is kept.
 */
export function removeCoveredRuns(runs, images, pageWidth = 0, pageHeight = 0) {
  const pageArea = number(pageWidth) * number(pageHeight);
  const covers = (images || []).filter(
    (image) => image.z !== undefined && image.z !== null
      && (pageArea <= 0 || number(image.w) * number(image.h) < 0.4 * pageArea)
  );
  const list = Array.from(runs || []);
  if (!covers.length) return list;

  /** Newer text drawn in a higher layer over the same spot. */
  const overlappedByHigherText = (run, size) => {
    const start = run.x;
    const end = run.x + estimatedWidth(run);
    for (const other of list) {
      if (
        other !== run
        && number(other.z) > number(run.z)
        && String(other.text || '').trim()
        && Math.abs(other.y - run.y) <= 0.5 * size
        && Math.min(end, other.x + estimatedWidth(other)) - Math.max(start, other.x) > 0.3 * (end - start)
      ) {
        return true;
      }
    }
    return false;
  };

  const visible = [];
  for (const run of list) {
    const z = run.z;
    if (z !== undefined && z !== null && String(run.text || '').trim()) {
      const size = number(run.size);
      const centerX = run.x + estimatedWidth(run) / 2;
      const centerY = run.y + 0.4 * size;
      const covering = covers.filter(
        (image) => image.z > z
          && image.x <= centerX && centerX <= image.x + image.w
          && image.y <= centerY && centerY <= image.y + image.h
      );
      // JPEGs are opaque, so covered text is invisible. PNG/GIF may be
      // transparent, so only drop text that newer text replaces.
      if (covering.some((image) => isOpaqueImage(image.src)) || (covering.length && overlappedByHigherText(run, size))) {
        continue;
      }
    }
    visible.push(run);
  }
  return visible;
}

/**
 * Turn thin line images that sit on a text line into "____" text.
 *
 * Fill-in blanks ("coursework in ______.") are often drawn as a 1px image
 * between two words. Long rules with no text beside them (section dividers)
 * stay images.
 *
 * Returns [runs, remainingImages].
 */
export function convertLineImagesToText(runs, images, pageWidth = 0) {
  const list = Array.from(runs || []);
  const remaining = [];
  const textRuns = list.filter((run) => String(run.text || '').trim());

  for (const image of images || []) {
    const isLine = number(image.h) > 0 && number(image.h) <= 3 && number(image.w) >= 3 * number(image.h);
    if (!isLine || (pageWidth && number(image.w) > 0.4 * pageWidth)) {
      remaining.push(image);
      continue;
    }

    const lineRuns = textRuns.filter(
      (run) => run.y <= image.y && image.y <= run.y + 1.4 * number(run.size)
    );
    const neighbours = lineRuns.filter(
      (run) => Math.abs(run.x + estimatedWidth(run) - image.x) <= 3 * number(run.size)
        || Math.abs(run.x - (image.x + image.w)) <= 3 * number(run.size)
    );
    if (!neighbours.length) {
      remaining.push(image);
      continue;
    }

    let model = neighbours[0];
    for (const run of neighbours) {
      if (Math.abs(run.x - image.x) < Math.abs(model.x - image.x)) model = run;
    }
    const size = number(model.size) || 1.0;
    const count = Math.max(2, Math.round(number(image.w) / (0.5 * size)));
    list.push({
      ...model,
      text: '_'.repeat(count),
      x: image.x,
      w: image.w,
      bold: false,
      italic: false,
    });
  }

  return [list, remaining];
}

/** Turn one extracted page into ordered blocks (paragraphs and images). */
export function layoutPage(page) {
  const width = number(page.width);
  const height = number(page.height);
  let images = page.images || [];
  let runs = removeCoveredRuns(page.runs, images, width, height);
  [runs, images] = convertLineImagesToText(runs, images, width);
  const paragraphs = buildParagraphs(buildLines(runs), width);
  images = attachImageBullets(paragraphs, images);

  const blocks = paragraphs.map((paragraph) => ({ type: 'paragraph', ...paragraph }));
  for (const image of images) {
    // Images that share vertical space with text - boxes and shading the text
    // is drawn on, or icons and figures beside it - must float at their exact
    // position instead of pushing the text down.
    let behind = paragraphs.some(
      (paragraph) => Math.min(image.y + image.h, paragraph.y_end) - Math.max(image.y, paragraph.y) > 1
    );
    // Images side by side (diagrams, galleries) cannot be stacked inline.
    behind = behind || images.some(
      (other) => other !== image
        && Math.min(image.y + image.h, other.y + other.h) - Math.max(image.y, other.y) > 1
    );
    // Thin rules and dividers: as inline pictures Word would give each a full
    // text line of height, adding drift on every page.
    behind = behind || number(image.h) <= 6;
    blocks.push({ type: 'image', ...image, behind });
  }

  blocks.sort((left, right) => (round1(left.y) - round1(right.y)) || left.x - right.x);
  return blocks;
}

export function paragraphText(paragraph) {
  return paragraph.segments.map((segment) => segment.text).join('');
}

/** Footer text with numbers ignored, so "Page 3" and "Page 4" match. */
export function footerKey(block) {
  return paragraphText(block).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Find page-footer lines: short text at the bottom of the page that repeats on
 * many pages (running titles, copyright lines, page numbers).
 *
 * Returns a set of footerKey() values.
 */
export function findRepeatingFooters(pages, pageBlocks, zone = 0.85) {
  if (pages.length < 3) return new Set();

  const counts = new Map();
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    const blocks = pageBlocks[index] || [];
    const height = number(page.height);
    if (height <= 0) continue;
    const seen = new Set();
    const visible = blocks.filter((block) => !block.behind).reverse();
    for (const block of visible) {
      if (
        block.type !== 'paragraph'
        || block.y < zone * height
        || (block.line_count ?? 1) > 2
      ) {
        break;
      }
      seen.add(footerKey(block));
    }
    for (const key of seen) counts.set(key, (counts.get(key) || 0) + 1);
  }

  const minimum = Math.max(2, Math.floor(0.2 * pages.length));
  const result = new Set();
  for (const [key, count] of counts) {
    if (key && count >= minimum) result.add(key);
  }
  return result;
}

/** Render extracted pages as plain text with page markers. */
export function renderText(pages) {
  const parts = [];
  for (const page of pages) {
    const paragraphs = layoutPage(page)
      .filter((block) => block.type === 'paragraph')
      .map(paragraphText);
    parts.push(`===== Page ${page.pageNum} =====`);
    parts.push(paragraphs.join('\n\n'));
  }
  return `${parts.join('\n\n').replace(/\s+$/, '')}\n`;
}
