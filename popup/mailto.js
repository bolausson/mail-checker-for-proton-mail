/**
 * Firefox's handler page for mailto: links (manifest protocol_handlers,
 * uriTemplate "/popup/mailto.html#%s"). Firefox loads it in place of the page
 * the link was on (or in a new tab, for a link in a frame) with the clicked
 * link in the fragment, encoded once.
 *
 * The background decides where the link goes (OPEN_MAILTO):
 * - Mail Checker's compose window, which the background opens; this tab then
 *   goes back to the page it replaced, or closes when it was opened for the
 *   link alone;
 * - Proton Mail's web compose, which this tab loads, as Firefox's other web
 *   mail handlers do. With no answer from the background it loads Proton
 *   Mail's web compose in the first account's slot, as the handler did before.
 *
 * No text of its own: the page is only on screen for a moment.
 */
const PopupMailtoHandler = (() => {
  'use strict';

  const WEB_COMPOSE = /^https:\/\/mail\.proton\.me\//;
  const FALLBACK = 'https://mail.proton.me/u/0/inbox#mailto=';

  /** The clicked link from the fragment, or '' when it does not decode. */
  function linkFrom(hash) {
    try { return decodeURIComponent(String(hash || '').replace(/^#/, '')); } catch (_) { return ''; }
  }

  /**
   * What this tab does with the background's answer: go 'back' to the page
   * it replaced, 'close' itself, or 'go' to Proton Mail's web compose.
   */
  function leave(reply, link, historyLength) {
    if (reply && reply.route === 'compose') return { action: historyLength > 1 ? 'back' : 'close' };
    if (reply && reply.route === 'web' && WEB_COMPOSE.test(String(reply.url || ''))) return { action: 'go', url: reply.url };
    return { action: 'go', url: FALLBACK + encodeURIComponent(/^mailto:/i.test(link) ? link : 'mailto:') };
  }

  async function run() {
    const link = linkFrom(location.hash);
    let reply = null;
    try { reply = await browser.runtime.sendMessage({ type: 'OPEN_MAILTO', uri: link }); } catch (_) { reply = null; }
    const next = leave(reply, link, window.history.length);
    if (next.action === 'back') { window.history.back(); return; }
    if (next.action === 'close') {
      try {
        const tab = await browser.tabs.getCurrent();
        if (tab) await browser.tabs.remove(tab.id);
      } catch (_) { /* a tab that cannot close stays blank */ }
      return;
    }
    location.replace(next.url);
  }

  if (typeof browser !== 'undefined' && typeof location !== 'undefined' && /\/popup\/mailto\.html$/.test(location.pathname)) run();
  return { linkFrom, leave };
})();
