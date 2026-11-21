// Runs one document: open the embed page, print its pages, extract text.
//
// Port of the export path in scribd-downloader.py (download_document ->
// save_pdf_pages_individually -> export_single_page). Selenium's
// execute_cdp_cmd becomes chrome.debugger.sendCommand; page scripts come from
// page-scripts.js.

import { PDFDocument } from '../vendor/pdf-lib.esm.min.js';
import { classifyLoadFailure } from './diagnostics.js';
import {
  countDocumentPages,
  countOuterPages,
  extractPageContent,
  hideCookieDialogs,
  injectPrintStyles,
  loadPageBatch,
  measureAndIsolatePage,
  pageExpression,
  pageSnapshot,
  prepareDocumentForPrint,
  releasePageBatch,
  waitForRenderStability,
} from './page-scripts.js';

const BATCH_SIZE = 8;
const TAB_LOAD_TIMEOUT_MS = 60_000;
const DOCUMENT_READY_TIMEOUT_MS = 30_000;
const PAGE_LOAD_TIMEOUT_MS = 120_000;
const RENDER_SETTLE_TIMEOUT_MS = 30_000;
const PRINT_TIMEOUT_MS = 600_000;
const EXTRACT_TIMEOUT_MS = 120_000;

/** Thrown when the user cancels, or when Chrome detaches the debugger. */
export class CancelledError extends Error {
  constructor(message = 'The download was cancelled.') {
    super(message);
    this.name = 'CancelledError';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function base64ToBytes(data) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function pageScriptError(details) {
  const description = details?.exception?.description || details?.text || 'The Scribd page script failed.';
  return new Error(String(description).split('\n')[0]);
}

// ------------------------------------------------------------- debugger

async function send(session, method, params = {}, timeoutMs = 0) {
  if (session.detached) throw new CancelledError();

  const request = chrome.debugger.sendCommand({ tabId: session.tabId }, method, params);
  try {
    return timeoutMs ? await withTimeout(request, timeoutMs, 'Chrome did not answer in time.') : await request;
  } catch (error) {
    if (session.detached || /not attached/i.test(String(error?.message || error))) throw new CancelledError();
    throw new Error(`${method} failed: ${String(error?.message || error)}`);
  }
}

async function evaluate(session, expression, { awaitPromise = false, timeoutMs = 0 } = {}) {
  const reply = await send(
    session,
    'Runtime.evaluate',
    { expression, awaitPromise, returnByValue: true },
    timeoutMs
  );
  if (reply?.exceptionDetails) throw pageScriptError(reply.exceptionDetails);
  return reply?.result?.value;
}

// ------------------------------------------------------------- waiting

function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      settle(value);
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(resolve);
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(reject, new CancelledError());
    };
    const timer = setTimeout(
      () => finish(reject, new Error('The document page did not finish loading.')),
      timeoutMs
    );

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab?.status === 'complete') finish(resolve);
      })
      .catch(() => {});
  });
}

/** Poll until the viewer has created its page list and the count is stable. */
async function waitForDocumentReady(session, isCancelled) {
  const deadline = Date.now() + DOCUMENT_READY_TIMEOUT_MS;
  let lastCount = -1;
  let stableChecks = 0;

  for (;;) {
    let count = 0;
    try {
      count = Number(await evaluate(session, pageExpression(countDocumentPages))) || 0;
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      count = 0;
    }

    if (count > 0 && count === lastCount) {
      stableChecks += 1;
      if (stableChecks >= 2) return count;
    } else {
      stableChecks = 0;
    }
    lastCount = count;

    if (Date.now() >= deadline) return count;
    if (isCancelled()) throw new CancelledError();
    await sleep(250);
  }
}

// ------------------------------------------------------------- printing

/** Print one page box to a one-sheet PDF. Returns null when the page is skipped. */
async function printPage(session, index) {
  const size = await evaluate(session, pageExpression(measureAndIsolatePage, index));
  if (!size) return null;

  const widthPx = Math.ceil(Number(size.width) || 0);
  const heightPx = Math.ceil(Number(size.height) || 0);
  if (widthPx <= 0 || heightPx <= 0) return null;

  await send(session, 'Emulation.setEmulatedMedia', { media: 'print' });

  const result = await send(
    session,
    'Page.printToPDF',
    {
      landscape: false,
      displayHeaderFooter: false,
      printBackground: true,
      scale: 1,
      paperWidth: widthPx / 96,
      paperHeight: heightPx / 96,
      marginTop: 0,
      marginBottom: 0,
      marginLeft: 0,
      marginRight: 0,
      preferCSSPageSize: true,
      pageRanges: '1',
      transferMode: 'ReturnAsBase64',
    },
    PRINT_TIMEOUT_MS
  );

  if (!result?.data) throw new Error(`Document page ${index + 1} produced no PDF.`);
  const bytes = base64ToBytes(result.data);

  const sheet = await PDFDocument.load(bytes, { updateMetadata: false });
  if (sheet.getPageCount() !== 1) {
    throw new Error(
      `Document page ${index + 1} produced ${sheet.getPageCount()} PDF sheets; expected exactly 1.`
    );
  }
  return bytes;
}

/** Drop the printed page DOM and ask Chrome to collect the memory. */
async function releaseBatch(session, pageNumbers) {
  await evaluate(session, pageExpression(releasePageBatch, pageNumbers));
  try {
    await send(session, 'HeapProfiler.collectGarbage');
  } catch (error) {
    if (error instanceof CancelledError) throw error;
  }
}

/** Merge the one-sheet PDFs, copying each page unchanged. */
async function mergeSheets(sheets) {
  const merged = await PDFDocument.create();
  for (const bytes of sheets) {
    const sheet = await PDFDocument.load(bytes, { updateMetadata: false });
    const [page] = await merged.copyPages(sheet, [0]);
    merged.addPage(page);
  }
  return merged.save();
}

// ------------------------------------------------------------- export

/**
 * Export one document.
 *
 * Returns { pdf, pages, pageCount }: the PDF bytes when 'pdf' was requested,
 * the extracted page data when 'txt' or 'docx' was requested, and the number
 * of pages the viewer showed.
 */
export async function exportDocument(job, { isCancelled = () => false, onProgress = () => {} } = {}) {
  const formats = Array.isArray(job?.formats) ? job.formats : [];
  const wantPdf = formats.includes('pdf');
  const wantContent = formats.includes('txt') || formats.includes('docx');

  const pages = [];
  const sheets = [];
  let pageCount = 0;
  let tabId = null;
  let attached = false;
  const session = { tabId: null, detached: false };

  const checkCancelled = () => {
    if (session.detached) throw new CancelledError();
    if (isCancelled()) throw new CancelledError();
  };

  // Closing the tab or pressing Cancel on Chrome's debugging bar detaches.
  const handleDetach = (source) => {
    if (source?.tabId === tabId) session.detached = true;
  };
  const handleTabRemoved = (removedId) => {
    if (removedId === tabId) session.detached = true;
  };

  try {
    checkCancelled();

    const tab = await chrome.tabs.create({ url: job.embedUrl, active: false });
    tabId = tab.id;
    session.tabId = tab.id;
    chrome.debugger.onDetach.addListener(handleDetach);
    chrome.tabs.onRemoved.addListener(handleTabRemoved);

    await waitForTabLoad(tabId, TAB_LOAD_TIMEOUT_MS);
    checkCancelled();

    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (error) {
      throw new Error(`Could not start the page printer: ${String(error?.message || error)}`);
    }
    attached = true;

    // The tab stays in the background, and Chrome does not render background
    // tabs, so requestAnimationFrame never fires there. Scribd's viewer loads
    // the document fonts from an animation frame and keeps the text of each
    // font hidden (display: none) until that font has loaded, so the pages
    // printed with their images but no text. Focus emulation makes Chrome
    // render the tab as if it were shown, without bringing it to the front.
    await send(session, 'Emulation.setFocusEmulationEnabled', { enabled: true });

    await waitForDocumentReady(session, isCancelled);
    checkCancelled();

    await evaluate(session, pageExpression(hideCookieDialogs));
    pageCount = Number(await evaluate(session, pageExpression(countOuterPages))) || 0;

    if (pageCount === 0) {
      let snapshot = {};
      try {
        snapshot = (await evaluate(session, pageExpression(pageSnapshot))) || {};
      } catch (error) {
        if (error instanceof CancelledError) throw error;
      }
      throw new Error(classifyLoadFailure(snapshot.title, snapshot.body, snapshot.url).message);
    }

    await evaluate(session, pageExpression(prepareDocumentForPrint));
    await evaluate(session, pageExpression(injectPrintStyles));
    await evaluate(session, 'window.scrollTo(0, 0)');

    onProgress({ step: wantPdf ? 'Loading pages' : 'Reading pages', page: 0, total: pageCount });

    for (let start = 0; start < pageCount; start += BATCH_SIZE) {
      checkCancelled();

      const end = Math.min(pageCount, start + BATCH_SIZE);
      const pageNumbers = [];
      for (let index = start; index < end; index += 1) pageNumbers.push(index + 1);

      const loaded = await evaluate(session, pageExpression(loadPageBatch, pageNumbers, PAGE_LOAD_TIMEOUT_MS), {
        awaitPromise: true,
        timeoutMs: PAGE_LOAD_TIMEOUT_MS + 30_000,
      });
      if (!loaded?.supported) throw new Error('Scribd did not expose its page loader for this document.');
      if (Array.isArray(loaded.failed) && loaded.failed.length) {
        const details = loaded.failed.map((item) => `${item.pageNum} (${item.reason})`).join(', ');
        throw new Error(`Failed to load Scribd page(s): ${details}`);
      }

      try {
        await evaluate(session, pageExpression(waitForRenderStability, RENDER_SETTLE_TIMEOUT_MS), {
          awaitPromise: true,
          timeoutMs: RENDER_SETTLE_TIMEOUT_MS + 15_000,
        });
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        // Render settling is best effort, as in the Python downloader.
      }

      if (wantContent) {
        // The print emulation would make every measurement zero.
        await send(session, 'Emulation.setEmulatedMedia', { media: '' });
        const extracted = await evaluate(session, pageExpression(extractPageContent, pageNumbers), {
          timeoutMs: EXTRACT_TIMEOUT_MS,
        });
        if (Array.isArray(extracted)) pages.push(...extracted);
      }

      for (const pageNumber of pageNumbers) {
        checkCancelled();
        onProgress({
          step: wantPdf
            ? `Printing page ${pageNumber} of ${pageCount}`
            : `Reading page ${pageNumber} of ${pageCount}`,
          page: pageNumber,
          total: pageCount,
        });
        if (wantPdf) {
          const sheet = await printPage(session, pageNumber - 1);
          if (sheet) sheets.push(sheet);
        }
      }

      await releaseBatch(session, pageNumbers);
    }

    checkCancelled();

    let pdf = null;
    if (wantPdf) {
      if (!sheets.length) throw new Error('No valid document pages were exported.');
      onProgress({ step: 'Merging pages', page: pageCount, total: pageCount });
      pdf = await mergeSheets(sheets);
    }

    return { pdf, pages: wantContent ? pages : [], pageCount };
  } finally {
    chrome.debugger.onDetach.removeListener(handleDetach);
    chrome.tabs.onRemoved.removeListener(handleTabRemoved);
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
    if (tabId !== null) await chrome.tabs.remove(tabId).catch(() => {});
  }
}
