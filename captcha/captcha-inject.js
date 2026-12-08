/**
 * Content script injected into account.proton.me at document_start.
 *
 * If the URL hash contains #ext-captcha=TOKEN, this script:
 * 1. Stops the original page from loading (React app)
 * 2. Replaces the page with a minimal verification container
 * 3. Iframes verify.proton.me/?methods=METHODS&token=TOKEN&embed=true
 *    (parent is account.proton.me): Proton's own verification page, which
 *    does a CAPTCHA, or proves ownership with a code sent by email or SMS
 * 4. Sends its answer (the token and the method, as its type) to the
 *    background, and shows the next step when Proton asks for one: after a
 *    CAPTCHA, the new session's user lookup can need ownership proved too
 */
(function () {
  const match = location.hash.match(/#ext-captcha=([^&]+)(?:&methods=(.+))?$/);
  if (!match) return; // Not a captcha request, let the page load normally

  const token = decodeURIComponent(match[1]);
  const methods = match[2] ? decodeURIComponent(match[2]) : 'captcha';

  // Proton's verification page for a challenge. embed=true tells it a page
  // holds it and takes its answer (as Proton's Android app does); framed it
  // knows that anyway, this keeps it so should that check ever change.
  const verifyUrl = (forMethods, forToken) => 'https://verify.proton.me/?methods=' + encodeURIComponent(forMethods) +
    '&token=' + encodeURIComponent(forToken) + '&embed=true';

  // Keep the extension's background awake while the puzzle is open. The
  // pending sign-in lives only in its memory, and the browser stops an idle
  // background after ~30 s: a slower solve then found nothing to finish, and
  // the frame lost the rules that let it load. A message every 20 s resets
  // that idle timer in Chrome and Firefox alike, the first one at once (the
  // idle clock has been running since the sign-in was sent). Stops once
  // solved (a CAPTCHA gets one attempt), once the background has no sign-in
  // pending, and after 15 minutes at the latest, when the background's
  // expiry (CAPTCHA_EXPIRE_MIN) ends the sign-in anyway.
  //
  // Known limit: Chrome slows timers in a tab hidden for 5+ minutes to about
  // one a minute, so a CAPTCHA tab left in the background that long can still
  // lose the sign-in. Nothing faster survives that alignment. A session Proton
  // already made (the verification of a new session) is then ended by the
  // next background (ProtonAccounts.endOrphanedHalfSessions).
  const KEEPALIVE_MS = 20 * 1000;
  const KEEPALIVE_MAX_MS = 15 * 60 * 1000;
  let keepAlive = null;
  let keepAliveStarted = 0;
  const stopKeepAlive = () => { if (keepAlive) { clearInterval(keepAlive); keepAlive = null; } };
  const ping = async () => {
    if (Date.now() - keepAliveStarted > KEEPALIVE_MAX_MS) { stopKeepAlive(); return; }
    try {
      const reply = await browser.runtime.sendMessage({ type: 'CAPTCHA_KEEPALIVE' });
      if (!reply || !reply.pending) stopKeepAlive();
    } catch (_) { /* extension reloading: try again next tick */ }
  };
  const startKeepAlive = () => {
    stopKeepAlive();
    keepAliveStarted = Date.now();
    keepAlive = setInterval(ping, KEEPALIVE_MS);
    ping();
  };
  startKeepAlive();

  // The challenge of the step on screen, sent with its answer (CAPTCHA_SOLVED)
  // and with leaving Proton's flow (CANCEL_PENDING_AUTH): the background acts
  // on either only for the challenge its sign-in waits for now, so a tab left
  // from an earlier sign-in changes nothing there.
  let challenge = token;

  // This page's own texts. It runs on account.proton.me without our
  // translations: the background sends them in the user's language
  // (VERIFY_PAGE_TEXTS), English until they arrive.
  const texts = {
    verifyTitle: 'Human Verification',
    verifyDescription: 'Complete the verification below to sign in.',
    verifyNextStep: 'One more step: Proton asks you to confirm it is you.',
    verifyLoadFailed: 'The verification could not load.',
    verifyLoadAgain: 'Load it again',
    verifyCancelled: 'Sign-in cancelled. Sign in again from the extension.',
    verifyUnknownReply: 'Login failed. Sign in again from the extension.',
    verifySigningIn: 'Verification complete, signing in...',
    verifySignedIn: 'Login successful! Returning to the extension...',
    verifyContinueInPopup: 'Continue in the extension popup...',
    loginFailed: 'Login failed',
  };
  // The tab's title: the heading, then the extension's name, which stays as it is.
  const pageTitle = () => texts.verifyTitle + ': Mail Checker for Proton Mail (unofficial)';
  let applyTexts = () => {};
  Promise.resolve()
    .then(() => browser.runtime.sendMessage({ type: 'VERIFY_PAGE_TEXTS' }))
    .then((reply) => {
      const got = reply && reply.texts;
      if (!got) return;
      for (const key of Object.keys(texts)) if (typeof got[key] === 'string' && got[key]) texts[key] = got[key];
      applyTexts();
    })
    .catch(() => { /* extension reloading: English stays */ });

  // Wait for <body> to appear, then take over the page
  const observer = new MutationObserver(() => {
    if (!document.body) return;
    observer.disconnect();

    // Stop loading the original page's resources
    window.stop();

    // Replace page content
    const style = document.createElement('style');
    style.textContent = `
      * { margin: 0; padding: 0; box-sizing: border-box; }
      body { display: flex; justify-content: center; align-items: flex-start;
             min-height: 100vh; padding: 40px 20px; background: #1B1340; color: #fff;
             font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
      .container { max-width: 560px; width: 100%; display: flex; flex-direction: column;
                   align-items: center; gap: 12px; text-align: center; }
      h1 { font-size: 18px; font-weight: 600; }
      .desc { font-size: 14px; color: #B4B0CC; }
      .frame-wrap { width: 100%; border-radius: 8px; overflow: hidden; background: #fff; }
      iframe { width: 100%; height: 720px; border: none; display: block; }
      #status { font-size: 13px; min-height: 20px; }
      .success { color: #28A745; }
      .error { color: #DC3545; }
    `;
    document.head.replaceChildren(style);
    // After the head is replaced, which takes its <title> with it: set before,
    // the tab showed the address unless the texts arrived later still.
    document.title = pageTitle();

    const container = document.createElement('div');
    container.className = 'container';
    const h1 = document.createElement('h1');
    h1.textContent = texts.verifyTitle;
    const desc = document.createElement('p');
    desc.className = 'desc';
    desc.textContent = texts.verifyDescription;
    applyTexts = () => {
      document.title = pageTitle();
      h1.textContent = texts.verifyTitle;
      desc.textContent = texts.verifyDescription;
    };
    const frameWrap = document.createElement('div');
    frameWrap.className = 'frame-wrap';
    const iframe = document.createElement('iframe');
    iframe.id = 'captcha-iframe';
    iframe.src = verifyUrl(methods, token);
    frameWrap.appendChild(iframe);
    const statusP = document.createElement('p');
    statusP.id = 'status';
    container.appendChild(h1);
    container.appendChild(desc);
    container.appendChild(frameWrap);
    container.appendChild(statusP);
    document.body.replaceChildren(container);

    // While a step's answer is with the background, the page takes no other.
    let busy = false;

    // The next step Proton asked for: its page in the same frame, ready for
    // the user again, the background kept awake for it as for the first.
    const showStep = (nextMethods, nextToken, text) => {
      challenge = nextToken;
      iframe.src = verifyUrl(nextMethods, nextToken);
      iframe.style.opacity = '';
      iframe.style.pointerEvents = '';
      statusP.textContent = text;
      statusP.className = '';
      startKeepAlive();
    };

    // Proton's page could not load what a step needs (an expired or refused
    // challenge, no network) and keeps its spinner: a way to load it again.
    const offerReload = () => {
      if (document.getElementById('verify-reload')) return;
      statusP.className = 'error';
      statusP.textContent = texts.verifyLoadFailed + ' ';
      const again = document.createElement('button');
      again.id = 'verify-reload';
      again.type = 'button';
      again.textContent = texts.verifyLoadAgain;
      again.addEventListener('click', () => {
        const src = iframe.src;
        iframe.src = 'about:blank';
        iframe.src = src;
        statusP.textContent = '';
        statusP.className = '';
      });
      statusP.appendChild(again);
    };

    // Listen for the answer from the verify.proton.me iframe.
    //
    // Proton's verify app broadcasts via JSON.stringify() + postMessage on
    // window.parent. The current message format is:
    //   { type: 'HUMAN_VERIFICATION_SUCCESS', payload: { token, type } }
    // sent as a STRING, type being the method done (captcha, ownership-email,
    // ownership-sms, ...). Also CLOSE (the user left its flow, e.g. "Edit
    // sign-in details") and ERROR (it could not load a step's data). We also
    // accept the older { type: 'pm_captcha', token } shape that earlier Proton
    // verify versions used (hCaptcha-era).
    window.addEventListener('message', async (event) => {
      if (event.origin !== 'https://verify.proton.me') return;
      // Our frame's page only, as Proton's own embedder checks.
      if (event.source !== iframe.contentWindow) return;

      let data = event.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (_) { return; }
      }
      if (!data) return;

      if (data.type === 'ERROR') { offerReload(); return; }
      if (data.type === 'CLOSE') {
        if (busy) return;
        // The user left the verification: the sign-in, and the session
        // Proton made for it, end now rather than at the expiry.
        stopKeepAlive();
        statusP.className = 'error';
        statusP.textContent = texts.verifyCancelled;
        iframe.style.opacity = '0.5';
        iframe.style.pointerEvents = 'none';
        try { browser.runtime.sendMessage({ type: 'CANCEL_PENDING_AUTH', challenge }); } catch (_) { /* extension reloading */ }
        return;
      }

      let solutionToken = null;
      let tokenType;
      if (data.type === 'HUMAN_VERIFICATION_SUCCESS') {
        solutionToken = data.payload && data.payload.token;
        tokenType = data.payload && data.payload.type;
      } else if (data.type === 'pm_captcha') {
        solutionToken = data.token; // legacy
        tokenType = 'captcha';
      }
      if (!solutionToken || busy) return;
      busy = true;
      stopKeepAlive();

      const status = document.getElementById('status');
      status.textContent = texts.verifySigningIn;
      status.className = 'success';

      iframe.style.opacity = '0.5';
      iframe.style.pointerEvents = 'none';

      try {
        const result = await browser.runtime.sendMessage({
          type: 'CAPTCHA_SOLVED',
          captchaToken: solutionToken,
          tokenType: typeof tokenType === 'string' ? tokenType : 'captcha',
          challenge,
        });

        // Proton wants another step (after a CAPTCHA, ownership proved with
        // a code by email or SMS): its page, in place of the solved one.
        if (result && result.needsCaptcha && result.humanVerificationToken) {
          busy = false;
          const next = Array.isArray(result.verificationMethods) && result.verificationMethods.length
            ? result.verificationMethods.join(',') : 'captcha';
          showStep(next, result.humanVerificationToken, texts.verifyNextStep);
          return;
        }

        // The CAPTCHA tab's only job is to clear human verification; any
        // further auth step (2FA, mailbox password) happens back in the
        // popup. Close + reopen the popup so the user continues in-place
        // and isn't left staring at a dead CAPTCHA page.
        const closeAndReopen = () => {
          setTimeout(
            () => browser.runtime.sendMessage({ type: 'CLOSE_THIS_TAB', reopenPopup: true }),
            1200
          );
        };

        if (result && result.success) {
          status.textContent = texts.verifySignedIn;
          status.className = 'success';
          closeAndReopen();
        } else if (result && (result.needs2FA || result.needsMailboxPassword)) {
          status.textContent = texts.verifyContinueInPopup;
          status.className = 'success';
          closeAndReopen();
        } else if (result && result.error) {
          // A CAPTCHA gets one attempt, as in Proton's own client: the
          // background has ended the sign-in, and the puzzle is not offered
          // again. Its text, as this page has no translations of its own:
          // ours in the user's language, followed where there is one by the
          // reason as Proton or the browser gave it.
          status.className = 'error';
          status.textContent = result.errorText || (texts.loginFailed + ': ' + result.error);
        } else {
          // An answer this page does not know: never "signing in" for good,
          // the way an unknown answer left it before.
          status.className = 'error';
          status.textContent = texts.verifyUnknownReply;
        }
      } catch (err) {
        status.textContent = texts.loginFailed + ': ' + err.message;
        status.className = 'error';
      }
    });
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  // In case body already exists (shouldn't at document_start, but just in case)
  if (document.body) {
    observer.disconnect();
    // Re-trigger by dispatching
    const fakeEvent = new Event('DOMContentLoaded');
    document.dispatchEvent(fakeEvent);
  }
})();
