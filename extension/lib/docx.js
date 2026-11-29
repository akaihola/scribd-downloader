// Word (.docx) writer: rebuilds each Scribd page as one Word section with the
// original page size, margins, fonts, colours, tab stops, indents and pictures.
// Writes the OOXML package directly (no python-docx, no DOM), reproducing what
// the Python downloader's write_docx_file() produces.

import { findRepeatingFooters, footerKey, layoutPage } from './layout.js';
import { createZip } from './zip.js';

const PX_TO_EMU = 9525; // 1 CSS px = 1/96 inch = 9525 EMU
const MIN_MARGIN_PX = 0.15 * 96;
const DEFAULT_PAPER_WIDTH_INCHES = 7.25;
const DEFAULT_PAPER_HEIGHT_INCHES = 10.5;
const PARAGRAPH_OFFSET_INCLUDES_SPACE = 1;
const BULLET_GLYPHS = new Set(['•', '●', '▪', '■', '◦', '·', '‣', '⁃']);
const DOT_LEADER = /[ \t]*(?:\.[ ]?){4,}[ \t]*|[ \t]*…{2,}[ \t]*/;

const NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
};
const PIC_URI = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function number(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

/** Python's round(): ties go to the even digit. */
function pyRound(value) {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Lengths are written in twips: 1 px = 0.75 pt = 15 twips. */
function twips(px) {
  return Math.round(px * 15);
}

/** Drawing sizes are written in EMU (1 px = 9525 EMU). */
function emu(px) {
  return Math.round(px * PX_TO_EMU);
}

/** Escape text for XML and drop characters XML cannot carry. */
export function escapeXml(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** File extension for a supported picture format, or null. */
function sniffImage(data) {
  const bytes = toBytes(data);
  if (!bytes || bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)) return 'tiff';
  return null;
}

function newParagraph() {
  return { props: [], runs: [], extra: [] };
}

function serializeParagraph(paragraph) {
  const props = paragraph.props.length ? `<w:pPr>${paragraph.props.join('')}</w:pPr>` : '';
  return `<w:p>${props}${paragraph.runs.join('')}${paragraph.extra.join('')}</w:p>`;
}

/** Text with tabs (and line breaks) as the separate elements Word expects. */
function textXml(text) {
  let out = '';
  String(text)
    .split('\n')
    .forEach((line, lineIndex) => {
      if (lineIndex > 0) out += '<w:br/>';
      line.split('\t').forEach((part, partIndex) => {
        if (partIndex > 0) out += '<w:tab/>';
        if (part) out += `<w:t xml:space="preserve">${escapeXml(part)}</w:t>`;
      });
    });
  return out;
}

/** <a:srcRect> for the visible part of a sprite image (fractions 0-1). */
function cropXml(crop) {
  if (!crop) return '';
  const values = {
    l: Math.round(clamp(number(crop.left), 0, 1) * 100000),
    t: Math.round(clamp(number(crop.top), 0, 1) * 100000),
    r: Math.round(clamp(number(crop.right), 0, 1) * 100000),
    b: Math.round(clamp(number(crop.bottom), 0, 1) * 100000),
  };
  const attrs = ['l', 't', 'r', 'b'].filter((side) => values[side]).map((side) => ` ${side}="${values[side]}"`);
  return attrs.length ? `<a:srcRect${attrs.join('')}/>` : '';
}

/** The <a:graphic> payload shared by inline and floating pictures. */
function graphicXml({ rid, cx, cy, id, name, crop }) {
  return '<a:graphic>'
    + `<a:graphicData uri="${PIC_URI}">`
    + '<pic:pic>'
    + `<pic:nvPicPr><pic:cNvPr id="${id}" name="${escapeXml(name)}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${rid}"/>${cropXml(crop)}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
    + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
    + '</pic:pic></a:graphicData></a:graphic>';
}

function inlineDrawingXml(picture) {
  const graphic = graphicXml(picture);
  return '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">'
    + `<wp:extent cx="${picture.cx}" cy="${picture.cy}"/>`
    + '<wp:effectExtent l="0" t="0" r="0" b="0"/>'
    + `<wp:docPr id="${picture.id}" name="${escapeXml(picture.name)}"/>`
    + '<wp:cNvGraphicFramePr/>'
    + `${graphic}</wp:inline></w:drawing></w:r>`;
}

/**
 * A picture placed behind the text at an exact position. x is measured from
 * the page's left edge, y from the top of the anchor paragraph.
 */
function floatingDrawingXml(picture) {
  const graphic = graphicXml(picture);
  return '<w:r><w:drawing>'
    + '<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0"'
    + ` relativeHeight="${picture.z}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">`
    + '<wp:simplePos x="0" y="0"/>'
    + `<wp:positionH relativeFrom="page"><wp:posOffset>${emu(picture.x)}</wp:posOffset></wp:positionH>`
    + `<wp:positionV relativeFrom="paragraph"><wp:posOffset>${emu(picture.y)}</wp:posOffset></wp:positionV>`
    + `<wp:extent cx="${picture.cx}" cy="${picture.cy}"/>`
    + '<wp:effectExtent l="0" t="0" r="0" b="0"/>'
    + '<wp:wrapNone/>'
    + `<wp:docPr id="${picture.id}" name="${escapeXml(picture.name)}"/>`
    + '<wp:cNvGraphicFramePr/>'
    + `${graphic}</wp:anchor></w:drawing></w:r>`;
}

function sectionProperties(section) {
  const landscape = section.width > section.height;
  const footerReference = section.footerRid
    ? `<w:footerReference w:type="default" r:id="${section.footerRid}"/>`
    : '';
  return `<w:sectPr>${footerReference}`
    + `<w:pgSz w:w="${twips(section.width)}" w:h="${twips(section.height)}"${landscape ? ' w:orient="landscape"' : ''}/>`
    + `<w:pgMar w:top="${twips(section.top)}" w:right="${twips(section.right)}"`
    + ` w:bottom="${twips(section.bottom)}" w:left="${twips(section.left)}"`
    + ` w:header="${twips(section.header)}" w:footer="${twips(section.footer)}" w:gutter="0"/>`
    + '<w:cols w:space="720"/><w:docGrid w:linePitch="360"/></w:sectPr>';
}

function contentTypeFor(ext) {
  if (ext === 'jpeg') return 'image/jpeg';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'bmp') return 'image/bmp';
  if (ext === 'tiff') return 'image/tiff';
  return 'image/png';
}

/**
 * Build a Word document from the extracted pages.
 *
 * @param {Array<object>} pages  pages as returned by the page script
 * @param {{loadImage?: (src: string, crop: object|null) => Promise<{data: Uint8Array, crop?: object|null}|null>}} options
 * @returns {Promise<{bytes: Uint8Array, failedImages: number}>}
 */
export async function buildDocx(pages = [], options = {}) {
  const loadImage = options.loadImage;
  const pageBlocks = pages.map((page) => layoutPage(page));
  const footerTexts = findRepeatingFooters(pages, pageBlocks);

  const media = [];
  const imageCache = new Map();
  const failed = { images: 0 };
  let drawingId = 0;
  let zOrder = 0;

  /**
   * Fetch (once per src) an image that Word can show. Returns
   * {name, data, crop, rid} or null; counts failures.
   */
  async function pictureFor(src, crop) {
    if (imageCache.has(src)) return imageCache.get(src);
    let result = null;
    if (typeof loadImage === 'function') {
      try {
        result = await loadImage(src, crop);
      } catch {
        result = null;
      }
    }
    const data = result ? toBytes(result.data) : null;
    const extension = data ? sniffImage(data) : null;
    if (!extension) {
      imageCache.set(src, null);
      return null;
    }
    const appliedCrop = result && Object.prototype.hasOwnProperty.call(result, 'crop') ? result.crop : crop;
    const entry = {
      index: media.length,
      name: `image${media.length + 1}.${extension}`,
      extension,
      data,
      crop: appliedCrop,
    };
    media.push(entry);
    imageCache.set(src, entry);
    return entry;
  }

  function textParagraph(block, gap, area) {
    const size = block.size;
    const lineCount = block.line_count ?? 1;
    let lineHeight = size * 1.2;
    if (lineCount > 1) {
      const pitch = (block.y_end - size - block.y) / (lineCount - 1);
      if (size <= pitch && pitch <= 3 * size) lineHeight = pitch;
    }
    lineHeight = Math.max(lineHeight, size * 1.05);

    const paragraph = newParagraph();
    const left = area.left;
    const contentWidth = area.content_width;
    const rightEdge = area.right_edge;

    const indent = clamp(block.x - left, 0, contentWidth * 0.8);
    let leftIndent = null;
    let rightIndent = null;
    let firstLine = null;
    let alignment = null;
    if (block.centered) {
      alignment = 'center';
    } else {
      const wrapIndent = clamp((block.x_wrap ?? block.x) - left, 0, contentWidth * 0.8);
      if (wrapIndent > 0.5) leftIndent = wrapIndent;
      if (Math.abs(indent - wrapIndent) > 0.5) {
        // Negative = hanging indent (bullets), positive = first-line indent.
        firstLine = indent - wrapIndent;
      }
      if (lineCount > 1) {
        // Wrap where the original wrapped (e.g. text inside a box), with the
        // same slack as the page's right margin.
        const right = left + contentWidth - (block.x_end + area.slack);
        if (right > size) rightIndent = right;
      }
    }

    const tabs = [];
    const stops = block.tab_stops || [];
    stops.forEach((tabX, index) => {
      if (index === stops.length - 1 && block.x_end >= rightEdge - 2 * size) {
        // Right-aligned column, e.g. dates or "City, State".
        tabs.push({ val: 'right', pos: Math.min(rightEdge - left, contentWidth) });
      } else {
        tabs.push({ val: 'left', pos: clamp(tabX - left, 0, contentWidth) });
      }
    });

    // Table-of-contents lines: "Title ........ 23" -> a tab with a dot leader,
    // like a real Word TOC, so the dots never wrap.
    const segments = block.segments.map((segment) => ({ text: segment.text, style: segment.style }));
    const fullText = segments.map((segment) => segment.text).join('');
    const leader = DOT_LEADER.exec(fullText);
    // Condense characters (never stretch) when Word's substitute font is wider
    // than Scribd's embedded font, so lines wrap where they did.
    let characterScale = null;
    if (block.width_ratio && !stops.length && !leader) {
      const scale = 100 * block.width_ratio;
      if (scale <= 97) characterScale = Math.round(clamp(scale, 50, 100));
    }
    if (
      leader
      && fullText.slice(leader.index + leader[0].length).trim()
      && fullText.slice(0, leader.index).trim()
    ) {
      for (const segment of segments) {
        if (DOT_LEADER.test(segment.text)) {
          segment.text = segment.text.replace(DOT_LEADER, '\t').replace(/\t\s*\t/g, '\t');
          break;
        }
      }
      tabs.push({ val: 'right', leader: 'dot', pos: Math.min(rightEdge - left, contentWidth) });
    }

    if (tabs.length) {
      paragraph.props.push(
        `<w:tabs>${tabs.map((tab) => `<w:tab w:val="${tab.val}"${tab.leader ? ` w:leader="${tab.leader}"` : ''} w:pos="${twips(tab.pos)}"/>`).join('')}</w:tabs>`
      );
    }
    const spaceBefore = Math.min(gap, area.page_height);
    paragraph.props.push(
      `<w:spacing w:before="${twips(spaceBefore)}" w:after="0" w:line="${twips(lineHeight)}" w:lineRule="exact"/>`
    );
    const indentAttrs = [];
    if (leftIndent !== null) indentAttrs.push(`w:left="${twips(leftIndent)}"`);
    if (firstLine !== null) {
      indentAttrs.push(
        firstLine < 0 ? `w:hanging="${twips(-firstLine)}"` : `w:firstLine="${twips(firstLine)}"`
      );
    }
    if (rightIndent !== null) indentAttrs.push(`w:right="${twips(rightIndent)}"`);
    if (indentAttrs.length) paragraph.props.push(`<w:ind ${indentAttrs.join(' ')}/>`);
    if (alignment) paragraph.props.push(`<w:jc w:val="${alignment}"/>`);

    for (const segment of segments) {
      let [fontName, fontSize, color, bold, italic, spacing] = segment.style;
      const isBullet = BULLET_GLYPHS.has(segment.text.trim());
      // Scribd often draws bullets in a tiny symbol font.
      if (isBullet) fontSize = Math.max(fontSize, size * 0.8);

      const runProps = [];
      if (fontName) {
        runProps.push(`<w:rFonts w:ascii="${escapeXml(fontName)}" w:hAnsi="${escapeXml(fontName)}"/>`);
      }
      if (bold) runProps.push('<w:b/>');
      if (italic) runProps.push('<w:i/>');
      if (color) runProps.push(`<w:color w:val="${color}"/>`);
      if (spacing) runProps.push(`<w:spacing w:val="${pyRound(spacing * 0.75 * 20)}"/>`);
      if (characterScale && !isBullet && !spacing) runProps.push(`<w:w w:val="${characterScale}"/>`);
      if (fontSize) runProps.push(`<w:sz w:val="${pyRound(clamp(fontSize, 1, 400) * 1.5)}"/>`);
      const runProperties = runProps.length ? `<w:rPr>${runProps.join('')}</w:rPr>` : '';
      paragraph.runs.push(`<w:r>${runProperties}${textXml(segment.text)}</w:r>`);
    }

    return { paragraph, height: lineCount * lineHeight };
  }

  async function imageParagraph(block, gap, area) {
    const image = await pictureFor(block.src, block.crop);
    if (!image) {
      failed.images += 1;
      return null;
    }
    const scale = Math.min(1, area.content_width / block.w);
    const width = block.w * scale;
    const height = block.h * scale;

    const paragraph = newParagraph();
    paragraph.props.push(
      `<w:spacing w:before="${twips(Math.min(gap, area.page_height))}" w:after="0" w:line="240" w:lineRule="auto"/>`
    );
    const indent = clamp(block.x - area.left, 0, area.content_width * 0.8);
    if (indent + width <= area.content_width) {
      paragraph.props.push(`<w:ind w:left="${twips(indent)}"/>`);
    }

    drawingId += 1;
    paragraph.runs.push(
      inlineDrawingXml({
        rid: `IMG${image.index}`,
        cx: emu(width),
        cy: emu(height),
        id: drawingId,
        name: image.name,
        crop: image.crop,
      })
    );
    return { paragraph, height };
  }

  /** Write flowing blocks top to bottom; returns their paragraphs for anchoring. */
  async function writeBlocks(blocks, top, area) {
    let cursor = top;
    const written = [];
    for (const block of blocks) {
      const gap = Math.max(0, block.y - cursor);
      let entry;
      if (block.type === 'image') {
        entry = await imageParagraph(block, gap, area);
        if (!entry) continue;
      } else {
        entry = textParagraph(block, gap, area);
      }
      written.push({ paragraph: entry.paragraph, y: block.y, gap, block });
      cursor = Math.max(cursor, block.y) + entry.height;
    }
    return written;
  }

  const bodyParts = [];
  const footers = [];
  let finalSection = null;

  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    const widthPx = number(page.width) || DEFAULT_PAPER_WIDTH_INCHES * 96;
    const heightPx = number(page.height) || DEFAULT_PAPER_HEIGHT_INCHES * 96;
    const blocks = pageBlocks[index];
    const flow = blocks.filter((block) => !block.behind);

    // Page footers (running titles, copyright lines, page numbers that repeat
    // at the bottom of many pages) go into the real Word footer, so they can
    // never be pushed onto an extra page.
    const footerBlocks = [];
    for (let position = flow.length - 1; position >= 0; position -= 1) {
      const block = flow[position];
      if (block.type === 'paragraph' && footerTexts.has(footerKey(block))) footerBlocks.unshift(block);
      else break;
    }
    const bodyBlocks = flow.slice(0, flow.length - footerBlocks.length);

    const leftEdge = flow.length ? Math.min(...flow.map((block) => block.x)) : 48;
    const rightEdge = flow.length
      ? Math.max(...flow.map((block) => (block.type === 'paragraph' ? block.x_end : block.x + block.w)))
      : widthPx - 48;
    const topEdge = bodyBlocks.length ? Math.min(...bodyBlocks.map((block) => block.y)) : 48;

    // Margins follow the original text area. The right margin gets a little
    // slack because substitute fonts are rarely an exact match.
    const slack = 0.02 * widthPx;
    const leftMargin = clamp(leftEdge, MIN_MARGIN_PX, widthPx * 0.4);
    const rightMargin = clamp(widthPx - rightEdge - slack, MIN_MARGIN_PX, widthPx * 0.4);
    const topMargin = clamp(topEdge, MIN_MARGIN_PX, heightPx * 0.4);
    let bottomMargin = MIN_MARGIN_PX;
    if (footerBlocks.length) {
      bottomMargin = clamp(heightPx - footerBlocks[0].y, MIN_MARGIN_PX, heightPx * 0.4);
    }
    const contentWidth = Math.max(96, widthPx - leftMargin - rightMargin);
    const area = {
      left: leftMargin,
      content_width: contentWidth,
      right_edge: rightEdge,
      page_height: heightPx,
      slack,
    };

    const footerRid = `rIdFooter${index + 1}`;
    let footerDistance = MIN_MARGIN_PX / 2;
    const footerParts = [];
    if (footerBlocks.length) {
      const footerTop = footerBlocks[0].y;
      const footerBottom = Math.max(
        ...footerBlocks.map((block) => block.y_end ?? block.y + (block.h ?? 0))
      );
      footerDistance = clamp(heightPx - footerBottom - 4, 0, bottomMargin);
      const written = await writeBlocks(footerBlocks, footerTop, area);
      for (const entry of written) footerParts.push(serializeParagraph(entry.paragraph));
    }
    footers.push({ name: `footer${index + 1}.xml`, xml: footerParts.length ? footerParts.join('') : '<w:p></w:p>' });

    const written = await writeBlocks(bodyBlocks, topMargin, area);
    if (!written.length) {
      const empty = newParagraph();
      empty.props.push(`<w:spacing w:before="${twips(topMargin)}" w:after="0"/>`);
      written.push({ paragraph: empty, y: topMargin, gap: 0, block: null });
    }
    // Paragraph objects stay un-serialized here so floating pictures can be
    // appended to them below.
    for (const entry of written) bodyParts.push(entry.paragraph);

    // Background and side images (boxes, rules, icons, diagrams) float at
    // their original spot. Each is anchored to the paragraph just above it and
    // positioned relative to that paragraph, so if Word sets the text a little
    // higher or lower, the picture moves with its text.
    for (const block of blocks) {
      if (!block.behind) continue;
      const image = await pictureFor(block.src, block.crop);
      if (!image) {
        failed.images += 1;
        continue;
      }
      const above = written.filter((entry) => entry.y <= block.y + 2);
      const anchor = above.length ? above[above.length - 1] : written[0];
      // Word measures paragraph-relative offsets from the top of the paragraph
      // including its space before.
      let offset = block.y - anchor.y + anchor.gap * PARAGRAPH_OFFSET_INCLUDES_SPACE;
      const anchorBlock = anchor.block;
      if (anchorBlock && anchorBlock.type === 'paragraph' && block.h <= 6) {
        // A rule just under a line of text: substitute fonts are often a
        // little taller, so keep the rule clear of the descenders.
        const belowText = block.y - anchorBlock.y_end;
        if (belowText >= 0 && belowText <= 0.6 * anchorBlock.size) offset += 0.15 * anchorBlock.size;
      }
      zOrder += 1;
      drawingId += 1;
      anchor.paragraph.extra.push(
        floatingDrawingXml({
          rid: `IMG${image.index}`,
          cx: emu(block.w),
          cy: emu(block.h),
          id: drawingId,
          name: image.name,
          crop: image.crop,
          x: block.x,
          y: offset,
          z: zOrder,
        })
      );
    }

    const section = sectionProperties({
      width: widthPx,
      height: heightPx,
      left: leftMargin,
      right: rightMargin,
      top: topMargin,
      bottom: bottomMargin,
      header: MIN_MARGIN_PX,
      footer: footerDistance,
      footerRid,
    });
    if (index === pages.length - 1) {
      finalSection = section;
    } else {
      const breakParagraph = newParagraph();
      breakParagraph.props.push(section);
      bodyParts.push(breakParagraph);
    }
  }

  const bodyXml = bodyParts.map((part) => serializeParagraph(part)).join('');
  if (!finalSection) {
    finalSection = sectionProperties({
      width: DEFAULT_PAPER_WIDTH_INCHES * 96,
      height: DEFAULT_PAPER_HEIGHT_INCHES * 96,
      left: 48,
      right: 48,
      top: 48,
      bottom: 48,
      header: MIN_MARGIN_PX,
      footer: MIN_MARGIN_PX / 2,
      footerRid: null,
    });
  }

  // Document relationships: one per footer part and per embedded image.
  const relationships = [];
  let relId = 0;
  const addRelationship = (type, target) => {
    relId += 1;
    relationships.push({ id: `rId${relId}`, type, target });
    return `rId${relId}`;
  };
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  addRelationship(`${REL}/styles`, 'styles.xml');
  addRelationship(`${REL}/settings`, 'settings.xml');
  for (const footer of footers) {
    footer.realRid = addRelationship(`${REL}/footer`, footer.name);
  }
  for (const item of media) {
    item.rid = addRelationship(`${REL}/image`, `media/${item.name}`);
  }
  // The section and picture XML above used placeholder ids; swap in the real
  // relationship ids now that every part has one.
  const documentBody = (bodyXml + finalSection)
    .replace(/r:id="rIdFooter(\d+)"/g, (match, index) => {
      const footer = footers[Number(index) - 1];
      return footer ? `r:id="${footer.realRid}"` : match;
    })
    .replace(/r:embed="IMG(\d+)"/g, (match, index) => {
      const item = media[Number(index)];
      return item ? `r:embed="${item.rid}"` : match;
    });

  const documentXml = `${XML_DECL}<w:document xmlns:w="${NS.w}" xmlns:r="${NS.r}" xmlns:wp="${NS.wp}"`
    + ` xmlns:a="${NS.a}" xmlns:pic="${NS.pic}"><w:body>${documentBody}</w:body></w:document>`;

  const footerFiles = footers.map((footer) => ({
    name: `word/${footer.name}`,
    data: `${XML_DECL}<w:ftr xmlns:w="${NS.w}" xmlns:r="${NS.r}" xmlns:wp="${NS.wp}" xmlns:a="${NS.a}" xmlns:pic="${NS.pic}">${footer.xml}</w:ftr>`,
  }));

  const extensions = [...new Set(media.map((item) => item.extension))];
  const contentTypes = `${XML_DECL}`
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + extensions.map((ext) => `<Default Extension="${ext}" ContentType="${contentTypeFor(ext)}"/>`).join('')
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    + '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
    + footers.map((footer, index) => `<Override PartName="/word/footer${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>`).join('')
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    + '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
    + '</Types>';

  const rootRels = `${XML_DECL}`
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
    + '</Relationships>';

  const documentRels = `${XML_DECL}`
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + relationships
      .map((item) => `<Relationship Id="${item.id}" Type="${item.type}" Target="${item.target}"/>`)
      .join('')
    + '</Relationships>';

  const stylesXml = `${XML_DECL}`
    + `<w:styles xmlns:w="${NS.w}">`
    + '<w:docDefaults><w:rPrDefault><w:rPr>'
    + '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="SimSun" w:cs="Times New Roman"/>'
    + '<w:sz w:val="22"/><w:szCs w:val="22"/>'
    + '<w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/>'
    + '</w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault>'
    + '</w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + '</w:styles>';

  const settingsXml = `${XML_DECL}`
    + `<w:settings xmlns:w="${NS.w}">`
    + '<w:zoom w:percent="100"/><w:defaultTabStop w:val="720"/><w:compat/>'
    + '</w:settings>';

  const coreXml = `${XML_DECL}`
    + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"'
    + ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"'
    + ' xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + '<dc:title></dc:title><dc:creator>Scribd Downloader</dc:creator>'
    + '</cp:coreProperties>';

  const appXml = `${XML_DECL}`
    + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
    + '<Application>Scribd Downloader</Application></Properties>';

  const entries = [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'docProps/core.xml', data: coreXml },
    { name: 'docProps/app.xml', data: appXml },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/settings.xml', data: settingsXml },
    { name: 'word/_rels/document.xml.rels', data: documentRels },
    ...footerFiles,
    ...media.map((item) => ({ name: `word/media/${item.name}`, data: item.data })),
  ];

  const bytes = await createZip(entries);
  return { bytes, failedImages: failed.images };
}
