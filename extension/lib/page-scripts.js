// Code that runs inside the Scribd embed page.
//
// Every script here is a port of the JavaScript scribd-downloader.py sends
// through driver.execute_script / execute_cdp_cmd. They are serialized with
// .toString() and evaluated in the page with chrome.debugger
// (Runtime.evaluate), so each function must be self-contained: no imports and
// no references to module scope. The engine checks the page's answers; these
// functions only read or change the page.

/**
 * Build a Runtime.evaluate expression that calls one of the functions below.
 * Arguments are inlined as JSON literals.
 */
export function pageExpression(fn, ...args) {
  const values = args.map((value) => JSON.stringify(value === undefined ? null : value)).join(', ');
  return `(${fn.toString()})(${values})`;
}

/** Dismiss and remove common cookie, consent, and privacy banners. */
export function hideCookieDialogs() {
  const closeButtonSelectors = [
    '[class*="cookie"] [class*="close"]',
    '[class*="cookie"] [class*="dismiss"]',
    '[class*="cookie"] button[aria-label*="close"]',
    '[class*="cookie"] button[aria-label*="Close"]',
    '[class*="consent"] [class*="close"]',
    '[class*="consent"] [class*="dismiss"]',
    '[class*="banner"] [class*="close"]',
    '[class*="banner"] [class*="dismiss"]',
    '[class*="notice"] [class*="close"]',
    '[class*="notice"] [class*="dismiss"]',
    'button[class*="close"]',
    'button[aria-label="Close"]',
    'button[aria-label="close"]',
    'button[aria-label="Dismiss"]',
    '[data-dismiss]',
    '[role="button"][class*="close"]',
  ];

  closeButtonSelectors.forEach((selector) => {
    try {
      document.querySelectorAll(selector).forEach((button) => button.click());
    } catch (error) {}
  });

  const cookieSelectors = [
    '[class*="cookie"]',
    '[class*="Cookie"]',
    '[class*="consent"]',
    '[class*="Consent"]',
    '[class*="gdpr"]',
    '[class*="GDPR"]',
    '[id*="cookie"]',
    '[id*="Cookie"]',
    '[id*="consent"]',
    '[id*="gdpr"]',
    '[class*="privacy-notice"]',
    '[class*="Privacy"]',
    '[class*="cookie-banner"]',
    '[class*="cookie-notice"]',
    '[class*="cookie-popup"]',
    '[class*="cookie-modal"]',
    '[class*="CookieConsent"]',
    '[class*="notice-banner"]',
    '.cc-window',
    '.cc-banner',
    '#onetrust-consent-sdk',
    '#onetrust-banner-sdk',
    '.evidon-banner',
    '.truste_box_overlay',
    '[class*="osano-cm"]',
    '[id*="osano"]',
  ];

  cookieSelectors.forEach((selector) => {
    try {
      document.querySelectorAll(selector).forEach((element) => element.remove());
    } catch (error) {}
  });

  document.querySelectorAll('*').forEach((element) => {
    try {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      const text = (element.innerText || '').toLowerCase();
      const fixedAtTop = (style.position === 'fixed' || style.position === 'sticky') && rect.top < 100;

      if (
        fixedAtTop &&
        (text.includes('cookie') ||
          text.includes('privacy') ||
          text.includes('consent') ||
          text.includes('analytics') ||
          text.includes('advertising') ||
          text.includes('personalization'))
      ) {
        element.remove();
      }
    } catch (error) {}
  });
}

/** How many Scribd pages the viewer currently knows about. */
export function countDocumentPages() {
  const outer = document.querySelectorAll('.outer_page').length;
  const manager = window.docManager;
  const managed = manager && manager.pages ? Object.values(manager.pages).filter(Boolean).length : 0;
  return Math.max(outer, managed);
}

/** How many page boxes are rendered right now (the export walks these). */
export function countOuterPages() {
  return document.querySelectorAll('.outer_page').length;
}

/** Title, URL and visible text, for explaining why a document did not load. */
export function pageSnapshot() {
  return {
    title: document.title || '',
    url: location.href || '',
    body: document.body ? document.body.innerText.slice(0, 4000) : '',
  };
}

/** Remove UI chrome and make the scroll containers printable. */
export function prepareDocumentForPrint() {
  const removed = { toolbarTop: false, toolbarBottom: false, containers: 0 };

  const toolbarTop = document.querySelector('.toolbar_top');
  if (toolbarTop) {
    toolbarTop.remove();
    removed.toolbarTop = true;
  }

  const toolbarBottom = document.querySelector('.toolbar_bottom');
  if (toolbarBottom) {
    toolbarBottom.remove();
    removed.toolbarBottom = true;
  }

  document.querySelectorAll('.document_scroller').forEach((element) => {
    element.setAttribute('data-scribd-print-root', 'true');
    element.style.position = 'static';
    element.style.top = 'auto';
    element.style.bottom = 'auto';
    element.style.left = 'auto';
    element.style.right = 'auto';
    element.style.overflow = 'visible';
    element.style.maxHeight = 'none';
    element.style.height = 'auto';
    element.style.margin = '0';
    element.style.padding = '0';
    removed.containers += 1;
  });

  return removed;
}

/** Install conservative print CSS without hiding Scribd document content. */
export function injectPrintStyles() {
  const existing = document.getElementById('scribd-print-styles');
  if (existing) {
    existing.remove();
  }

  const style = document.createElement('style');
  style.id = 'scribd-print-styles';
  style.textContent = `
    [class*="cookie"],
    [class*="Cookie"],
    [class*="consent"],
    [class*="Consent"],
    [class*="gdpr"],
    [class*="privacy-notice"],
    [class*="notice-banner"],
    [id*="cookie"],
    [id*="consent"],
    [class*="osano-cm"],
    [id*="osano"] {
        display: none !important;
        visibility: hidden !important;
        opacity: 0 !important;
        height: 0 !important;
        overflow: hidden !important;
    }

    [data-scribd-print-root="true"],
    .document_scroller {
        position: static !important;
        top: auto !important;
        right: auto !important;
        bottom: auto !important;
        left: auto !important;
        overflow: visible !important;
        height: auto !important;
        max-height: none !important;
        margin: 0 !important;
        padding: 0 !important;
    }

    @media print {
        html,
        body {
            margin: 0 !important;
            padding: 0 !important;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
        }

        .toolbar_top,
        .toolbar_bottom {
            display: none !important;
        }

        [data-scribd-print-root="true"],
        .document_scroller {
            position: static !important;
            top: auto !important;
            right: auto !important;
            bottom: auto !important;
            left: auto !important;
            overflow: visible !important;
            height: auto !important;
            max-height: none !important;
            margin: 0 !important;
            padding: 0 !important;
        }

        mjx-container,
        .MathJax,
        .katex,
        math,
        svg {
            visibility: visible !important;
            overflow: visible !important;
        }
    }
  `;

  document.head.appendChild(style);
}

/**
 * Load one bounded batch of page DOM, image assets and text.
 *
 * Resolves { supported, failed }; never rejects for a page that merely takes
 * too long, so the engine can report which pages failed.
 */
export async function loadPageBatch(pageNumbers, timeoutMs) {
  const manager = window.docManager;
  if (!manager || !manager.pages) {
    return { supported: false };
  }

  // Scribd keeps the text of each document font hidden (.ff0, .ff1, ...
  // { display: none }) until that font has loaded; printing earlier loses it.
  function textShown(root) {
    return Array.from(root.querySelectorAll('.text_layer [class]')).every(
      (element) =>
        !/(^|\s)ff[0-9a-z]+(\s|$)/i.test(element.getAttribute('class')) ||
        getComputedStyle(element).display !== 'none'
    );
  }

  const states = pageNumbers.map((pageNum) => ({
    pageNum,
    page: manager.pages[pageNum],
    error: null,
  }));
  const startedAt = Date.now();

  for (const state of states) {
    if (!state.page) {
      state.error = 'page object missing';
      continue;
    }

    try {
      if (!state.page.innerPageElem && !state.page.loadHasStarted) {
        state.page.load();
      }
    } catch (error) {
      state.error = String(error);
    }
  }

  return await new Promise((resolve) => {
    const timer = setInterval(() => {
      let ready = 0;

      for (const state of states) {
        if (state.error) {
          ready += 1;
          continue;
        }

        const page = state.page;
        if (!page.innerPageElem) {
          continue;
        }

        try {
          page.display();
          if (!page._imagesTurnedOn) {
            page.turnOnImages();
          }
        } catch (error) {
          state.error = String(error);
          ready += 1;
          continue;
        }

        const images = Array.from(page.innerPageElem.querySelectorAll('img'));
        if (images.filter((image) => !image.complete).length === 0 && textShown(page.innerPageElem)) {
          ready += 1;
        }
      }

      if (ready === states.length) {
        clearInterval(timer);
        resolve({
          supported: true,
          failed: states
            .filter((state) => state.error)
            .map((state) => ({ pageNum: state.pageNum, reason: state.error })),
        });
        return;
      }

      if (Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        resolve({
          supported: true,
          failed: states
            .filter(
              (state) =>
                state.error ||
                !state.page ||
                !state.page.innerPageElem ||
                Array.from(state.page.innerPageElem.querySelectorAll('img')).some((image) => !image.complete) ||
                !textShown(state.page.innerPageElem)
            )
            .map((state) => ({
              pageNum: state.pageNum,
              reason:
                state.error ||
                (state.page &&
                state.page.innerPageElem &&
                Array.from(state.page.innerPageElem.querySelectorAll('img')).every((image) => image.complete)
                  ? 'page fonts did not load'
                  : 'page or image load timed out'),
            })),
        });
      }
    }, 50);
  });
}

/**
 * Wait for fonts, images, and page dimensions to settle before printing.
 *
 * The Python version ticks on requestAnimationFrame. A background tab does
 * not paint, so it uses plain timers instead; the sample itself is unchanged.
 */
export async function waitForRenderStability(timeoutMs) {
  const start = performance.now();
  let stableTicks = 0;
  let lastSample = '';

  function sample() {
    const pages = Array.from(document.querySelectorAll("[class*='page']"));
    const heights = pages.slice(0, 12).map((element) => Math.round(element.getBoundingClientRect().height));
    const pendingImages = Array.from(document.images || []).filter((image) => !image.complete).length;
    return JSON.stringify({ pageCount: pages.length, heights, pendingImages });
  }

  return await new Promise((resolve) => {
    let timer = null;

    function finish(timedOut) {
      if (timer) {
        clearTimeout(timer);
      }
      resolve({ timedOut, sample: lastSample || sample() });
    }

    function tick() {
      lastSample = sample();
      const parsed = JSON.parse(lastSample);
      const isBusy = parsed.pendingImages > 0;

      if (!isBusy && lastSample === window.__scribdLastRenderSample) {
        stableTicks += 1;
      } else {
        stableTicks = 0;
      }

      window.__scribdLastRenderSample = lastSample;

      if (stableTicks >= 2) {
        finish(false);
        return;
      }

      if (performance.now() - start >= timeoutMs) {
        finish(true);
        return;
      }

      timer = setTimeout(tick, 200);
    }

    const fontsReady =
      document.fonts && document.fonts.ready ? document.fonts.ready.catch(() => undefined) : Promise.resolve();
    fontsReady.then(() => {
      timer = setTimeout(tick, 200);
    });
  });
}

/**
 * Infer a paper size from the first rendered Scribd page.
 *
 * Kept from the Python downloader for document-level paper readings; the
 * export itself measures each page box before printing it.
 */
export function detectDocumentPaperSize() {
  const candidates = ['.outer_page', '.newpage', '.outer_page_container', "[class*='page']"];

  for (const selector of candidates) {
    const element = document.querySelector(selector);
    if (!element) {
      continue;
    }

    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return {
        widthInches: Math.max(1, Math.round((rect.width / 96) * 1000) / 1000),
        heightInches: Math.max(1, Math.round((rect.height / 96) * 1000) / 1000),
        selector,
      };
    }
  }

  return {
    widthInches: 7.25,
    heightInches: 10.5,
    selector: 'default',
  };
}

/**
 * Measure one page box and isolate it for printing.
 *
 * Marks the page with data-export-target and installs an @page rule the size
 * of the page box, so Chrome prints exactly one sheet. Returns { width,
 * height } in CSS pixels, or null when the page element is missing.
 */
export function measureAndIsolatePage(targetIndex) {
  const pages = Array.from(document.querySelectorAll('.outer_page'));
  const target = pages[targetIndex];

  if (!target) {
    return null;
  }

  const oldStyle = document.getElementById('isolated-page-print-style');
  if (oldStyle) {
    oldStyle.remove();
  }

  // Restore all pages before measuring.
  pages.forEach((page) => {
    page.style.removeProperty('display');
    page.style.removeProperty('visibility');
    page.style.removeProperty('position');
    page.style.removeProperty('top');
    page.style.removeProperty('left');
    page.style.removeProperty('right');
    page.style.removeProperty('bottom');
    page.style.removeProperty('margin');
    page.style.removeProperty('break-after');
    page.style.removeProperty('page-break-after');
    page.style.removeProperty('break-before');
    page.style.removeProperty('page-break-before');
  });

  const rect = target.getBoundingClientRect();
  const width = Math.ceil(rect.width);
  const height = Math.ceil(rect.height);

  // Mark the target instead of relying on nth-child.
  pages.forEach((page) => {
    page.removeAttribute('data-export-target');
  });
  target.setAttribute('data-export-target', 'true');

  const style = document.createElement('style');
  style.id = 'isolated-page-print-style';
  style.textContent = `
    @page {
        size: ${width}px ${height}px;
        margin: 0;
    }

    @media print {
        html,
        body {
            width: ${width}px !important;
            height: ${height}px !important;
            min-width: ${width}px !important;
            min-height: ${height}px !important;
            max-width: ${width}px !important;
            max-height: ${height}px !important;

            margin: 0 !important;
            padding: 0 !important;

            overflow: hidden !important;

            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
        }

        .outer_page {
            display: none !important;
        }

        .outer_page[data-export-target="true"] {
            display: block !important;
            visibility: visible !important;

            position: absolute !important;

            top: 0 !important;
            left: 0 !important;
            right: auto !important;
            bottom: auto !important;

            width: ${width}px !important;
            height: ${height}px !important;

            min-width: 0 !important;
            min-height: 0 !important;

            max-width: none !important;
            max-height: none !important;

            margin: 0 !important;
            padding: 0 !important;

            transform: none !important;

            break-before: auto !important;
            break-after: auto !important;
            break-inside: auto !important;

            page-break-before: auto !important;
            page-break-after: auto !important;
            page-break-inside: auto !important;

            overflow: hidden !important;
        }
    }
  `;

  document.head.appendChild(style);

  return { width, height };
}

/** Release printed page DOM and image resources from Chrome. */
export function releasePageBatch(pageNumbers) {
  const manager = window.docManager;
  if (!manager || !manager.pages) {
    return;
  }

  for (const pageNum of pageNumbers) {
    const page = manager.pages[pageNum];
    if (!page) {
      continue;
    }

    try {
      page.remove();
    } catch (error) {
      const container = document.getElementById(`outer_page_${pageNum}`);
      if (container) {
        const inner = container.querySelector('.newpage');
        if (inner) {
          inner.remove();
        }
      }
    }
  }
}

/**
 * Read the text runs and images of loaded Scribd pages from the live HTML.
 *
 * Scribd renders each page as absolutely positioned HTML with its uploaded
 * fonts, sizes and colours, plus <img> tags for figures. Positions and sizes
 * are in the CSS pixel space of the .outer_page box the PDF prints, so
 * 1px == 0.75pt.
 */
export function extractPageContent(pageNumbers) {
  const scaleCache = new Map();

  function ownScale(element) {
    const transform = getComputedStyle(element).transform;
    if (!transform || transform === 'none') {
      return 1;
    }
    const match = transform.match(/matrix(3d)?\(([^)]+)\)/);
    if (!match) {
      return 1;
    }
    const values = match[2].split(',').map(parseFloat);
    return Math.hypot(values[0], values[1]) || 1;
  }

  function cumulativeScale(element, root) {
    if (!element || element === root.parentElement) {
      return 1;
    }
    if (scaleCache.has(element)) {
      return scaleCache.get(element);
    }
    const scale = ownScale(element) * cumulativeScale(element.parentElement, root);
    scaleCache.set(element, scale);
    return scale;
  }

  function fontName(fontFamily) {
    const names = fontFamily
      .split(',')
      .map((name) => name.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
    // Scribd names embedded fonts ff0, ff1, ...; the next entry is the
    // original font's closest system equivalent.
    const real = names.find((name) => !/^ff[0-9a-z]+$/i.test(name));
    return real || names[0] || '';
  }

  const measureContext = document.createElement('canvas').getContext('2d');

  // Scribd stacks text and image layers (e.g. text z=2, images z=3,
  // text z=4). Text in a lower layer can be hidden under an image.
  function layerZ(element) {
    const layer = element.closest('.text_layer, .image_layer');
    if (!layer) {
      return 0;
    }
    return parseInt(getComputedStyle(layer).zIndex, 10) || 0;
  }

  return pageNumbers.map((pageNum) => {
    const outer = document.getElementById(`outer_page_${pageNum}`);
    if (!outer) {
      return { pageNum, width: 0, height: 0, runs: [], images: [] };
    }

    const base = outer.getBoundingClientRect();
    const textRoots = outer.querySelectorAll('.text_layer');
    const roots = textRoots.length ? Array.from(textRoots) : [outer];
    const runs = [];

    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const text = node.textContent;
        if (!text) {
          continue;
        }

        const parent = node.parentElement;
        const style = getComputedStyle(parent);
        if (style.visibility === 'hidden' || style.display === 'none') {
          continue;
        }

        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          continue;
        }

        const size = parseFloat(style.fontSize) * cumulativeScale(parent, outer);
        const weight = parseInt(style.fontWeight, 10) || 400;
        const family = fontName(style.fontFamily);

        // Width of the visible glyphs (trailing spaces carry Scribd's huge
        // word-spacing, so leave them out) and the width the same text takes
        // in the substitute font Word will use. Their ratio lets the DOCX
        // keep line widths.
        let visibleWidth = 0;
        let fallbackWidth = 0;
        let visibleLeft = 0;
        measureContext.font = `${style.fontStyle} ${weight} ${size}px "${family}"`;
        const spaceWidth = measureContext.measureText(' ').width;
        const trimmed = text.replace(/\s+$/, '');
        const lead = trimmed.length - trimmed.replace(/^\s+/, '').length;
        if (trimmed.length > lead) {
          const visibleRange = document.createRange();
          visibleRange.setStart(node, lead);
          visibleRange.setEnd(node, trimmed.length);
          const visibleRect = visibleRange.getBoundingClientRect();
          visibleWidth = visibleRect.width;
          visibleLeft = visibleRect.left - base.left;
          fallbackWidth = measureContext.measureText(trimmed.slice(lead).replace(/\u00a0/g, ' ')).width;
        }

        runs.push({
          text,
          vx: visibleLeft,
          vw: visibleWidth,
          fw: fallbackWidth,
          sw: spaceWidth,
          x: rect.left - base.left,
          y: rect.top - base.top,
          w: rect.width,
          size,
          color: style.color,
          font: family,
          bold: weight >= 600 || /bold|black|heavy/i.test(family),
          italic: style.fontStyle !== 'normal' || /italic|oblique/i.test(family),
          spacing: (parseFloat(style.letterSpacing) || 0) * cumulativeScale(parent, outer),
          z: layerZ(parent),
        });
      }
    }

    // Scribd reuses one image as a sprite and shows part of it with
    // CSS clip: rect(top, right, bottom, left). Report the visible area plus
    // crop fractions.
    function clipFractions(image) {
      const clip = getComputedStyle(image).clip;
      const width = image.offsetWidth;
      const height = image.offsetHeight;
      const crop = { top: 0, right: 1, bottom: 1, left: 0 };
      const match = clip && clip.match(/rect\(([^)]+)\)/);
      if (!match || !width || !height) {
        return crop;
      }
      const parts = match[1].split(/[,\s]+/).filter(Boolean);
      if (parts.length !== 4) {
        return crop;
      }
      const value = (part, fallback, total) =>
        part === 'auto' ? fallback : Math.min(1, Math.max(0, parseFloat(part) / total));
      crop.top = value(parts[0], 0, height);
      crop.right = value(parts[1], 1, width);
      crop.bottom = value(parts[2], 1, height);
      crop.left = value(parts[3], 0, width);
      return crop;
    }

    const images = Array.from(outer.querySelectorAll('img'))
      .map((image) => {
        const rect = image.getBoundingClientRect();
        const crop = clipFractions(image);
        // Also cut away anything outside the page box.
        const left = Math.max(rect.left + crop.left * rect.width, base.left);
        const right = Math.min(rect.left + crop.right * rect.width, base.right);
        const top = Math.max(rect.top + crop.top * rect.height, base.top);
        const bottom = Math.min(rect.top + crop.bottom * rect.height, base.bottom);
        return {
          src: image.currentSrc || image.src || '',
          x: left - base.left,
          y: top - base.top,
          w: right - left,
          h: bottom - top,
          z: layerZ(image),
          crop:
            rect.width && rect.height
              ? {
                  left: (left - rect.left) / rect.width,
                  top: (top - rect.top) / rect.height,
                  right: (rect.right - right) / rect.width,
                  bottom: (rect.bottom - bottom) / rect.height,
                }
              : null,
        };
      })
      .filter((image) => image.src && image.w >= 1 && image.h >= 1 && image.w * image.h >= 16);

    return { pageNum, width: base.width, height: base.height, runs, images };
  });
}
