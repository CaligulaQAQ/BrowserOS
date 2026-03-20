import type { ProtocolApi } from '@browseros/cdp-protocol/protocol-api'
import type {
  CaptchaDetectionResult,
  CaptchaType,
} from '../lib/clients/capsolver/types'

export type DetectResult = CaptchaDetectionResult
export type CaptchaTypeParam = CaptchaType

/** JS injected into page to detect captcha type and siteKey */
const DETECT_CAPTCHA_JS = `(function() {
  var result = { found: false, type: 'unknown', siteKey: null, extra: null };

  // ReCaptcha v2/v3
  var recaptchaEl = document.querySelector('.g-recaptcha, [data-sitekey], iframe[src*="recaptcha"]');
  if (recaptchaEl) {
    result.found = true;
    result.siteKey = recaptchaEl.getAttribute('data-sitekey') || null;
    if (!result.siteKey) {
      var iframe = document.querySelector('iframe[src*="recaptcha"]');
      if (iframe) {
        var m = iframe.src.match(/[?&]k=([^&]+)/);
        if (m) result.siteKey = m[1];
      }
    }
    // Detect v3 vs v2
    var scripts = document.querySelectorAll('script[src*="recaptcha"]');
    var isV3 = false;
    for (var i = 0; i < scripts.length; i++) {
      if (scripts[i].src.indexOf('render=') !== -1 && scripts[i].src.indexOf('render=explicit') === -1) {
        isV3 = true;
        if (!result.siteKey) {
          var sm = scripts[i].src.match(/render=([^&]+)/);
          if (sm && sm[1] !== 'explicit') result.siteKey = sm[1];
        }
      }
    }
    result.type = isV3 ? 'ReCaptchaV3' : 'ReCaptchaV2';
    return result;
  }

  // hCaptcha
  var hcaptchaEl = document.querySelector('.h-captcha, [data-hcaptcha-sitekey], iframe[src*="hcaptcha"]');
  if (hcaptchaEl) {
    result.found = true;
    result.type = 'HCaptcha';
    result.siteKey = hcaptchaEl.getAttribute('data-sitekey')
      || hcaptchaEl.getAttribute('data-hcaptcha-sitekey') || null;
    if (!result.siteKey) {
      var hIframe = document.querySelector('iframe[src*="hcaptcha"]');
      if (hIframe) {
        var hm = hIframe.src.match(/sitekey=([^&]+)/);
        if (hm) result.siteKey = hm[1];
      }
    }
    return result;
  }

  // Cloudflare Turnstile
  var turnstileEl = document.querySelector('.cf-turnstile, [data-sitekey][data-turnstile-callback], iframe[src*="challenges.cloudflare.com"]');
  if (turnstileEl) {
    result.found = true;
    result.type = 'Turnstile';
    result.siteKey = turnstileEl.getAttribute('data-sitekey') || null;
    if (!result.siteKey) {
      var tIframe = document.querySelector('iframe[src*="challenges.cloudflare.com"]');
      if (tIframe) {
        var tm = tIframe.src.match(/sitekey=([^&]+)/);
        if (tm) result.siteKey = tm[1];
      }
    }
    return result;
  }

  // FunCaptcha (Arkose Labs)
  var funcaptchaEl = document.querySelector('#FunCaptcha, iframe[src*="funcaptcha"], iframe[src*="arkoselabs"]');
  if (funcaptchaEl) {
    result.found = true;
    result.type = 'FunCaptcha';
    var fIframe = document.querySelector('iframe[src*="funcaptcha"], iframe[src*="arkoselabs"]');
    if (fIframe) {
      var fm = fIframe.src.match(/public_key=([^&]+)/);
      if (fm) result.siteKey = fm[1];
    }
    return result;
  }

  // GeeTest v4 (check before v3 since v4 elements are more specific)
  var geetestV4El = document.querySelector('.geetest_btn, [data-geetest-captcha-id], script[src*="gt4.js"], script[src*="gcaptcha4"]');
  if (geetestV4El) {
    result.found = true;
    result.type = 'GeeTestV4';
    var captchaId = null;
    var gtEl = document.querySelector('[data-geetest-captcha-id]');
    if (gtEl) captchaId = gtEl.getAttribute('data-geetest-captcha-id');
    if (!captchaId && typeof window.initGeetest4 !== 'undefined') {
      try {
        var scripts = document.querySelectorAll('script');
        for (var gi = 0; gi < scripts.length; gi++) {
          var gm = scripts[gi].textContent.match(/captcha_id[ \\t]*[:=][ \\t]*['"](\\w+)['"]/);

          if (gm) { captchaId = gm[1]; break; }
        }
      } catch(e) {}
    }
    result.siteKey = captchaId;
    result.extra = { geetestVersion: 4 };
    return result;
  }

  // GeeTest v3
  var geetestV3El = document.querySelector('.geetest_radar_tip, .geetest_btn_click, [name="geetest_challenge"], script[src*="gt.js"]');
  if (geetestV3El) {
    result.found = true;
    result.type = 'GeeTestV3';
    var gt = null;
    var challenge = null;
    var gtInput = document.querySelector('[name="geetest_gt"]');
    var challengeInput = document.querySelector('[name="geetest_challenge"]');
    if (gtInput) gt = gtInput.value;
    if (challengeInput) challenge = challengeInput.value;
    if (!gt) {
      try {
        var scripts = document.querySelectorAll('script');
        for (var si = 0; si < scripts.length; si++) {
          var sm = scripts[si].textContent.match(/gt[ \\t]*[:=][ \\t]*['"](\\w+)['"]/);

          if (sm) { gt = sm[1]; break; }
        }
      } catch(e) {}
    }
    result.siteKey = gt;
    result.extra = { geetestVersion: 3, challenge: challenge };
    return result;
  }

  // Generic slider/puzzle captcha (custom implementations)
  // Detect by looking for slider-like UI patterns
  var sliderEl = document.querySelector(
    '[class*="slider"][class*="btn"], [class*="slide"][class*="verify"], ' +
    '[class*="captcha"][class*="drag"], [class*="drag"][class*="handler"]'
  );
  function isVisible(el) {
    if (!el) return false;
    var rect = el.getBoundingClientRect();
    var style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.opacity !== '0';
  }
  if (!sliderEl) {
    // Custom slide-verify widgets used by some domestic sites
    sliderEl = document.querySelector(
      '.verifybox .verify-bar-area, .verifybox .verify-left-bar, .verifybox .verify-move-block, ' +
      '.verify-slider, .slide-verify, .slider-verify'
    );
    if (sliderEl && !isVisible(sliderEl)) sliderEl = null;
  }
  if (!sliderEl) {
    // Look for a captcha container with a slide bar
    var containers = document.querySelectorAll('[class*="captcha"], [class*="verify"]');
    for (var ci = 0; ci < containers.length; ci++) {
      if (!isVisible(containers[ci])) continue;
      var slideBar = containers[ci].querySelector('[class*="slider"], [class*="slide"], [class*="drag"]');
      if (!slideBar) {
        slideBar = containers[ci].querySelector('.verify-bar-area, .verify-left-bar, .verify-move-block');
      }
      if (slideBar) {
        var sbBox = slideBar.getBoundingClientRect();
        if (sbBox.width > 150 && sbBox.height > 20 && sbBox.height < 80) {
          sliderEl = slideBar;
          break;
        }
      }
    }
  }
  if (sliderEl) {
    result.found = true;
    result.type = 'GeeTestV3';
    result.extra = { geetestVersion: 0, isGenericSlider: true, vendor: 'custom-slide-verify' };
    return result;
  }

  return result;
})()`

/** JS to inject the solved captcha token back into the page */
const INJECT_RECAPTCHA_TOKEN_JS = `(function(token) {
  // Set textarea value (reCAPTCHA stores response here)
  var textarea = document.querySelector('#g-recaptcha-response, [name="g-recaptcha-response"], textarea.g-recaptcha-response');
  if (textarea) {
    textarea.style.display = 'block';
    textarea.value = token;
    textarea.style.display = 'none';
  }
  // Also set for invisible recaptcha in iframes
  var textareas = document.querySelectorAll('textarea[name="g-recaptcha-response"]');
  for (var i = 0; i < textareas.length; i++) {
    textareas[i].value = token;
  }
  // Fire the callback if defined
  if (typeof window.___grecaptcha_cfg !== 'undefined') {
    try {
      var clients = window.___grecaptcha_cfg.clients;
      if (clients) {
        for (var cid in clients) {
          var client = clients[cid];
          // Walk the object tree looking for callback functions
          function findCallback(obj, depth) {
            if (depth > 5 || !obj) return;
            for (var key in obj) {
              if (typeof obj[key] === 'function' && key.length < 3) {
                try { obj[key](token); } catch(e) {}
              } else if (typeof obj[key] === 'object') {
                findCallback(obj[key], depth + 1);
              }
            }
          }
          findCallback(client, 0);
        }
      }
    } catch(e) {}
  }
  // Try explicit callback
  var el = document.querySelector('.g-recaptcha, [data-sitekey]');
  if (el) {
    var cbName = el.getAttribute('data-callback');
    if (cbName && typeof window[cbName] === 'function') {
      window[cbName](token);
    }
  }
  return true;
})`

const INJECT_HCAPTCHA_TOKEN_JS = `(function(token) {
  var textarea = document.querySelector('[name="h-captcha-response"], textarea.h-captcha-response');
  if (textarea) {
    textarea.value = token;
  }
  // Also set the hidden input
  var input = document.querySelector('input[name="h-captcha-response"]');
  if (input) input.value = token;
  // Fire callback
  var el = document.querySelector('.h-captcha, [data-hcaptcha-sitekey]');
  if (el) {
    var cbName = el.getAttribute('data-callback');
    if (cbName && typeof window[cbName] === 'function') {
      window[cbName](token);
    }
  }
  // hcaptcha API
  if (typeof hcaptcha !== 'undefined' && hcaptcha.getRespKey) {
    try {
      var widgetId = hcaptcha.getWidgetID ? hcaptcha.getWidgetID() : 0;
      // Force set via internal state
    } catch(e) {}
  }
  return true;
})`

const INJECT_GEETEST_TOKEN_JS = `(function(token) {
  try {
    var parsed = typeof token === 'string' ? JSON.parse(token) : token;
    // GeeTest v3: set hidden input values
    var validateInput = document.querySelector('[name="geetest_validate"]');
    var challengeInput = document.querySelector('[name="geetest_challenge"]');
    var secCodeInput = document.querySelector('[name="geetest_seccode"]');
    if (validateInput && parsed.geetest_validate) {
      validateInput.value = parsed.geetest_validate;
    }
    if (challengeInput && parsed.geetest_challenge) {
      challengeInput.value = parsed.geetest_challenge;
    }
    if (secCodeInput && parsed.geetest_seccode) {
      secCodeInput.value = parsed.geetest_seccode;
    }
    // GeeTest v4: try to invoke the success callback
    if (parsed.captcha_output) {
      var inputs = document.querySelectorAll('input[type="hidden"]');
      for (var i = 0; i < inputs.length; i++) {
        if (inputs[i].name === 'captcha_output' || inputs[i].name === 'lot_number' ||
            inputs[i].name === 'pass_token' || inputs[i].name === 'gen_time') {
          inputs[i].value = parsed[inputs[i].name] || '';
        }
      }
    }
    // Try triggering any registered success callback
    if (typeof window.geetestCallback === 'function') {
      window.geetestCallback(parsed);
    }
    if (typeof window.captchaObj !== 'undefined' && typeof window.captchaObj.appendTo === 'function') {
      // GeeTest object exists, try to trigger success
    }
  } catch(e) {
    // Fallback: set as raw token in validate field
    var vInput = document.querySelector('[name="geetest_validate"]');
    if (vInput) vInput.value = token;
  }
  return true;
})`

const INJECT_TURNSTILE_TOKEN_JS = `(function(token) {
  // Turnstile stores in a hidden input
  var inputs = document.querySelectorAll('input[name="cf-turnstile-response"], input[name="turnstile-response"]');
  for (var i = 0; i < inputs.length; i++) {
    inputs[i].value = token;
  }
  // Also check for textarea
  var ta = document.querySelector('textarea[name="cf-turnstile-response"]');
  if (ta) ta.value = token;
  // Fire callback
  var el = document.querySelector('.cf-turnstile');
  if (el) {
    var cbName = el.getAttribute('data-callback');
    if (cbName && typeof window[cbName] === 'function') {
      window[cbName](token);
    }
  }
  // Turnstile JS API
  if (typeof turnstile !== 'undefined' && turnstile.getResponse) {
    try {
      var wid = document.querySelector('.cf-turnstile iframe');
      // The token is already injected, try to trigger form submission
    } catch(e) {}
  }
  return true;
})`

export async function detectCaptcha(
  session: ProtocolApi,
  pageUrl: string,
): Promise<CaptchaDetectionResult> {
  const result = await session.Runtime.evaluate({
    expression: DETECT_CAPTCHA_JS,
    returnByValue: true,
  })

  const detection = result.result?.value as
    | {
        found: boolean
        type: string
        siteKey: string | null
        extra: Record<string, unknown> | null
      }
    | undefined

  if (!detection || !detection.found) {
    return { found: false, type: 'unknown', pageUrl }
  }

  return {
    found: true,
    type: detection.type as CaptchaType,
    siteKey: detection.siteKey ?? undefined,
    pageUrl,
    extra: detection.extra ?? undefined,
  }
}

export async function injectCaptchaToken(
  session: ProtocolApi,
  type: CaptchaType,
  token: string,
): Promise<boolean> {
  let expression: string

  switch (type) {
    case 'ReCaptchaV2':
    case 'ReCaptchaV3':
      expression = `(${INJECT_RECAPTCHA_TOKEN_JS})(${JSON.stringify(token)})`
      break
    case 'HCaptcha':
      expression = `(${INJECT_HCAPTCHA_TOKEN_JS})(${JSON.stringify(token)})`
      break
    case 'Turnstile':
      expression = `(${INJECT_TURNSTILE_TOKEN_JS})(${JSON.stringify(token)})`
      break
    case 'GeeTestV3':
    case 'GeeTestV4':
      expression = `(${INJECT_GEETEST_TOKEN_JS})(${JSON.stringify(token)})`
      break
    default:
      return false
  }

  const result = await session.Runtime.evaluate({
    expression,
    returnByValue: true,
  })

  return result.result?.value === true
}
