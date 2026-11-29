// Explains why a Scribd embed showed no pages.
//
// Port of classify_load_failure from scribd-downloader.py. The wording is
// adjusted for a browser extension: there are no SCRIBD_* environment
// variables to point at.

const BOT_CHECK_MARKERS = [
  'just a moment',
  'checking your browser',
  'verify you are human',
  'attention required',
  'cf-chl',
  'enable javascript and cookies',
];

const DENIED_MARKERS = ['access denied', '403 forbidden', 'blocked'];

const NOT_FOUND_MARKERS = [
  'document not found',
  "can't display this document",
  'page not found',
  '404',
  'no longer available',
  'has been removed',
];

function includesAny(text, markers) {
  return markers.some((marker) => text.includes(marker));
}

/**
 * Guess why the document did not load, from what the page displays.
 *
 * Returns { code, message }: a short code the popup can branch on and a
 * human-readable explanation.
 */
export function classifyLoadFailure(title, bodyText, currentUrl) {
  const titleText = String(title == null ? '' : title).toLowerCase();
  const text = String(bodyText == null ? '' : bodyText).toLowerCase();
  const url = String(currentUrl == null ? '' : currentUrl).toLowerCase();
  const combined = `${titleText}\n${text}`;

  if (includesAny(combined, BOT_CHECK_MARKERS)) {
    return {
      code: 'bot-check',
      message:
        'Scribd showed a bot check (Cloudflare). This usually happens on VPN or data-centre connections. Try again from a home network, or open the document in a normal tab to pass the check.',
    };
  }

  if (includesAny(combined, DENIED_MARKERS)) {
    return {
      code: 'denied',
      message: 'Scribd denied access from this network. VPN and data-centre IP addresses are often blocked.',
    };
  }

  if (includesAny(combined, NOT_FOUND_MARKERS)) {
    return {
      code: 'not-found',
      message: 'The document was not found. It may have been deleted or made private.',
    };
  }

  if (url.includes('secret_password')) {
    return {
      code: 'bad-password',
      message: 'The secret_password in this shared link may be wrong or expired.',
    };
  }

  if (combined.includes('private')) {
    return {
      code: 'private',
      message:
        'The document may be private. Use the full shared link, including its secret_password parameter.',
    };
  }

  if (url.includes('/login') || combined.includes('log in') || combined.includes('sign in')) {
    return {
      code: 'login',
      message: 'Scribd redirected to a login page. This document may require an account.',
    };
  }

  return {
    code: 'no-pages',
    message:
      'The Scribd viewer did not load any pages. The network may be slow, or Scribd may be blocking this connection. Try again, or open the link in a normal tab to see what Scribd shows.',
  };
}
