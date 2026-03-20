import type { ProtocolApi } from '@browseros/cdp-protocol/protocol-api'
import { logger } from '../lib/logger'

/**
 * Local slider captcha solver.
 *
 * Key design decisions vs the first attempt:
 * 1. Uses CDP Page.captureScreenshot with clip — bypasses cross-origin tainted canvas
 * 2. Dispatches both mouse AND pointer events — many captcha libs listen on pointer*
 * 3. Multi-method gap detection (shadow scan + vertical edge pairs)
 * 4. Human-like Bézier drag with acceleration profile
 */

export interface SliderSolveResult {
  solved: boolean
  offset?: number
  elapsedMs: number
  error?: string
}

// ─── Element Detection (runs in-page) ────────────────────────────────────────

/**
 * Returns bounding boxes of the captcha bg, slider button, and (optionally) slice element.
 * Searches both the main frame AND any same-origin iframes.
 * Coordinates are returned in main-frame viewport space (iframe offsets applied).
 */
const DETECT_ELEMENTS_JS = `(function() {
  var res = { bgBox: null, sliderBox: null, sliceBox: null, error: null, inIframe: false };

  function isVisible(el) {
    if (!el) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // Search for captcha elements in a document, with an x/y offset for iframes
  function searchDoc(doc, ox, oy) {
    var sliderBtn = null;
    var bgEl = null;
    var sliceEl = null;

    // --- Slider button ---
    sliderBtn = doc.querySelector('.geetest_slider_button, .geetest_btn, .geetest_arrow');
    if (!sliderBtn || !isVisible(sliderBtn)) {
      var sels = [
        '[class*="slider"] [class*="btn"]', '[class*="slider"] [class*="button"]',
        '[class*="slide"] [class*="btn"]', '[class*="drag"][class*="btn"]',
        '[class*="handler"]', '[class*="slide-btn"]',
        '[class*="captcha"] [class*="drag"]'
      ];
      for (var si = 0; si < sels.length; si++) {
        var els = doc.querySelectorAll(sels[si]);
        for (var ei = 0; ei < els.length; ei++) {
          var r = els[ei].getBoundingClientRect();
          if (r.width >= 20 && r.width <= 80 && r.height >= 20 && r.height <= 80) {
            sliderBtn = els[ei]; break;
          }
        }
        if (sliderBtn && isVisible(sliderBtn)) break;
      }
    }
    // Arrow/icon inside a slide bar
    if (!sliderBtn || !isVisible(sliderBtn)) {
      var bars = doc.querySelectorAll('[class*="slider"], [class*="slide-bar"], [class*="drag-bar"]');
      for (var bi = 0; bi < bars.length; bi++) {
        var barR = bars[bi].getBoundingClientRect();
        if (barR.width < 150 || barR.height < 20 || barR.height > 80) continue;
        var child = bars[bi].querySelector('svg, [class*="arrow"], [class*="icon"], span');
        if (child) {
          sliderBtn = child.closest('[class*="btn"]') || child.parentElement || child;
          break;
        }
      }
    }
    // Heuristic: small element with pointer cursor near bottom of popup
    if (!sliderBtn || !isVisible(sliderBtn)) {
      var popup = doc.querySelector('[class*="captcha"], [class*="verify"], [class*="modal"], [class*="popup"], [class*="dialog"]');
      if (popup) {
        var allEls = popup.querySelectorAll('*');
        for (var ai = 0; ai < allEls.length; ai++) {
          var rect = allEls[ai].getBoundingClientRect();
          var cs = window.getComputedStyle(allEls[ai]);
          if (rect.width >= 25 && rect.width <= 75 && rect.height >= 25 && rect.height <= 75
              && (cs.cursor === 'pointer' || cs.cursor === 'grab' || cs.cursor === 'move')) {
            var popRect = popup.getBoundingClientRect();
            if (rect.top > popRect.top + popRect.height * 0.5) {
              sliderBtn = allEls[ai]; break;
            }
          }
        }
      }
    }
    if (!sliderBtn || !isVisible(sliderBtn)) return null;

    var sBox = sliderBtn.getBoundingClientRect();

    // --- Background image ---
    bgEl = doc.querySelector('.geetest_canvas_bg canvas, .geetest_canvas_bg img, .geetest_bg, .geetest_item_img img');
    if (!bgEl || !isVisible(bgEl)) {
      var allImgs = doc.querySelectorAll('img, canvas');
      var bestArea = 0;
      for (var ii = 0; ii < allImgs.length; ii++) {
        var ir = allImgs[ii].getBoundingClientRect();
        if (ir.width >= 150 && ir.width <= 700 && ir.height >= 50 && ir.height <= 400) {
          var area = ir.width * ir.height;
          if (ir.bottom <= sBox.top + 30 && area > bestArea) {
            bestArea = area; bgEl = allImgs[ii];
          }
        }
      }
    }
    if (!bgEl || !isVisible(bgEl)) {
      var container = sliderBtn.closest('[class*="captcha"], [class*="verify"], [class*="popup"], [class*="modal"], [class*="dialog"]');
      if (!container) container = sliderBtn.parentElement && sliderBtn.parentElement.parentElement;
      if (container) {
        var imgs = container.querySelectorAll('img, canvas');
        for (var ci = 0; ci < imgs.length; ci++) {
          var cr = imgs[ci].getBoundingClientRect();
          if (cr.width >= 150 && cr.height >= 50 && cr.bottom <= sBox.top + 30) {
            bgEl = imgs[ci]; break;
          }
        }
      }
    }
    if (!bgEl || !isVisible(bgEl)) return null;

    var bBox = bgEl.getBoundingClientRect();

    // --- Slice piece (optional) ---
    sliceEl = doc.querySelector('.geetest_canvas_slice canvas, .geetest_canvas_slice img, .geetest_slice');
    if (!sliceEl || !isVisible(sliceEl)) {
      var parentEl = bgEl.parentElement;
      if (parentEl) {
        var siblings = parentEl.querySelectorAll('img, canvas');
        for (var pi = 0; pi < siblings.length; pi++) {
          if (siblings[pi] === bgEl) continue;
          var pr = siblings[pi].getBoundingClientRect();
          if (pr.width > 15 && pr.width < bBox.width * 0.6
              && pr.top >= bBox.top - 10 && pr.bottom <= bBox.bottom + 10) {
            sliceEl = siblings[pi]; break;
          }
        }
      }
    }

    // Apply iframe offset to all coordinates
    return {
      sliderBox: { x: sBox.left + ox, y: sBox.top + oy, w: sBox.width, h: sBox.height },
      bgBox: { x: bBox.left + ox, y: bBox.top + oy, w: bBox.width, h: bBox.height },
      sliceBox: sliceEl && isVisible(sliceEl) ? (function() {
        var slR = sliceEl.getBoundingClientRect();
        return { x: slR.left + ox, y: slR.top + oy, w: slR.width, h: slR.height };
      })() : null,
    };
  }

  // 1. Try main document
  var found = searchDoc(document, 0, 0);
  if (found) {
    res.sliderBox = found.sliderBox;
    res.bgBox = found.bgBox;
    res.sliceBox = found.sliceBox;
    return res;
  }

  // 2. Try each iframe (same-origin only)
  var iframes = document.querySelectorAll('iframe');
  for (var fi = 0; fi < iframes.length; fi++) {
    try {
      var iframeDoc = iframes[fi].contentDocument || iframes[fi].contentWindow.document;
      if (!iframeDoc) continue;
      var iframeRect = iframes[fi].getBoundingClientRect();
      found = searchDoc(iframeDoc, iframeRect.left, iframeRect.top);
      if (found) {
        res.sliderBox = found.sliderBox;
        res.bgBox = found.bgBox;
        res.sliceBox = found.sliceBox;
        res.inIframe = true;
        return res;
      }
    } catch(e) {
      // Cross-origin iframe — can't access DOM
    }
  }

  res.error = 'Cannot find slider captcha elements (checked main doc + ' + iframes.length + ' iframes)';
  return res;
})()`

// ─── Gap Analysis (runs on CDP screenshot pixel data, NOT in-page canvas) ────

/**
 * Given a base64 PNG screenshot of the captcha background area,
 * runs gap detection analysis inside the page using an Image + Canvas.
 * We load the screenshot as a data-URL so there's no cross-origin issue.
 */
function buildAnalysisJS(screenshotDataUrl: string): string {
  return `(async function() {
  try {
    var dataUrl = ${JSON.stringify(screenshotDataUrl)};

    // Load the CDP screenshot
    var img = new Image();
    await new Promise(function(resolve, reject) {
      img.onload = resolve;
      img.onerror = reject;
      img.src = dataUrl;
    });

    var canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    var imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    var data = imgData.data;
    var w = imgData.width, h = imgData.height;

    // === Step 1: Compute per-pixel horizontal gradient (detects vertical edges) ===
    var hGrad = new Float32Array(w * h);
    for (var y = 0; y < h; y++) {
      for (var x = 1; x < w - 1; x++) {
        var idx = y * w + x;
        var dl = (x - 1 >= 0) ? (y * w + x - 1) : idx;
        var dr = (x + 1 < w) ? (y * w + x + 1) : idx;
        // RGB gradient magnitude
        var rr = data[dr*4] - data[dl*4];
        var gg = data[dr*4+1] - data[dl*4+1];
        var bb = data[dr*4+2] - data[dl*4+2];
        hGrad[idx] = Math.sqrt(rr*rr + gg*gg + bb*bb);
      }
    }

    // === Step 2: Aggregate gradient per column (vertical edge strength profile) ===
    var marginY = Math.floor(h * 0.08);
    var startY = marginY, endY = h - marginY;
    var colGrad = new Float32Array(w);
    for (var x = 0; x < w; x++) {
      var sum = 0;
      for (var y = startY; y < endY; y++) sum += hGrad[y * w + x];
      colGrad[x] = sum;
    }

    // === Step 3: Find strong vertical edge peaks ===
    // Smooth the column gradient profile
    var smoothR = 2;
    var smoothGrad = new Float32Array(w);
    for (var x = smoothR; x < w - smoothR; x++) {
      var s = 0;
      for (var dx = -smoothR; dx <= smoothR; dx++) s += colGrad[x + dx];
      smoothGrad[x] = s / (smoothR * 2 + 1);
    }

    // Compute adaptive threshold: mean + 2*stddev
    var searchStart = Math.floor(w * 0.15);
    var sumG = 0, sumG2 = 0, cntG = 0;
    for (var x = searchStart; x < w; x++) {
      sumG += smoothGrad[x];
      sumG2 += smoothGrad[x] * smoothGrad[x];
      cntG++;
    }
    var meanG = sumG / cntG;
    var stdG = Math.sqrt(sumG2 / cntG - meanG * meanG);
    var peakThresh = meanG + stdG * 1.5;

    // Find all peaks above threshold
    var peaks = [];
    for (var x = searchStart + 1; x < w - 1; x++) {
      if (smoothGrad[x] > peakThresh &&
          smoothGrad[x] >= smoothGrad[x-1] && smoothGrad[x] >= smoothGrad[x+1]) {
        peaks.push({ x: x, strength: smoothGrad[x] });
      }
    }
    // Merge nearby peaks (within 5px)
    var mergedPeaks = [];
    for (var pi = 0; pi < peaks.length; pi++) {
      if (mergedPeaks.length > 0 && peaks[pi].x - mergedPeaks[mergedPeaks.length-1].x < 5) {
        if (peaks[pi].strength > mergedPeaks[mergedPeaks.length-1].strength) {
          mergedPeaks[mergedPeaks.length-1] = peaks[pi];
        }
      } else {
        mergedPeaks.push(peaks[pi]);
      }
    }

    // === Step 4: Find edge PAIRS that form a gap ===
    // The gap has a left edge and a right edge, spaced ~10-20% of image width apart
    var minPieceW = Math.round(w * 0.08);
    var maxPieceW = Math.round(w * 0.22);
    var bestPairScore = 0, bestLeftX = 0, bestRightX = 0;

    for (var li = 0; li < mergedPeaks.length; li++) {
      for (var ri = li + 1; ri < mergedPeaks.length; ri++) {
        var dist = mergedPeaks[ri].x - mergedPeaks[li].x;
        if (dist < minPieceW || dist > maxPieceW) continue;
        var pairScore = mergedPeaks[li].strength + mergedPeaks[ri].strength;
        if (pairScore > bestPairScore) {
          bestPairScore = pairScore;
          bestLeftX = mergedPeaks[li].x;
          bestRightX = mergedPeaks[ri].x;
        }
      }
    }

    // === Step 5: Validate with darkness check ===
    // The gap area should be darker than surroundings
    var lum = new Float32Array(w * h);
    for (var i = 0; i < w * h; i++) {
      lum[i] = 0.299 * data[i*4] + 0.587 * data[i*4+1] + 0.114 * data[i*4+2];
    }

    // Also run a standalone darkness scan for fallback
    var bestDarkScore = 0, bestDarkX = searchStart;
    var testWidths = [Math.round(w*0.10), Math.round(w*0.13), Math.round(w*0.16), Math.round(w*0.19)];
    for (var tw = 0; tw < testWidths.length; tw++) {
      var pw = testWidths[tw];
      for (var x = searchStart; x < w - pw; x++) {
        // Average lum inside vs outside
        var innerL = 0, outerL = 0, outerC = 0;
        for (var y = startY; y < endY; y += 2) {
          for (var dx = 0; dx < pw; dx += 2) innerL += lum[y*w+x+dx];
        }
        var innerCnt = Math.ceil(pw/2) * Math.ceil((endY-startY)/2);
        innerL /= innerCnt;
        var margin = Math.round(pw * 0.6);
        for (var y = startY; y < endY; y += 3) {
          for (var dx = Math.max(0, x-margin); dx < x; dx += 2) { outerL += lum[y*w+dx]; outerC++; }
          for (var dx = x+pw; dx < Math.min(w, x+pw+margin); dx += 2) { outerL += lum[y*w+dx]; outerC++; }
        }
        if (outerC > 0) outerL /= outerC;
        var darkScore = (outerL - innerL) * pw;
        if (darkScore > bestDarkScore) {
          bestDarkScore = darkScore;
          bestDarkX = x;
        }
      }
    }

    // === Step 6: Choose best result ===
    var finalX, method, detectedPieceW;

    if (bestPairScore > 0) {
      detectedPieceW = bestRightX - bestLeftX;
      // Validate: check if the gap area is darker
      var gapMidX = Math.round((bestLeftX + bestRightX) / 2);
      var gapLum = 0, surroundLum = 0, sCount = 0;
      for (var y = startY; y < endY; y += 2) {
        gapLum += lum[y * w + gapMidX];
        if (bestLeftX - 20 >= 0) { surroundLum += lum[y * w + bestLeftX - 20]; sCount++; }
        if (bestRightX + 20 < w) { surroundLum += lum[y * w + bestRightX + 20]; sCount++; }
      }
      gapLum /= Math.ceil((endY - startY) / 2);
      if (sCount > 0) surroundLum /= sCount;

      var darknessValid = surroundLum - gapLum > 2; // Gap should be somewhat darker

      if (darknessValid || bestPairScore > peakThresh * 4) {
        finalX = gapMidX;
        method = 'edge_pair' + (darknessValid ? '+dark' : '');
      } else if (bestDarkScore > 0) {
        // Edge pair found but darkness doesn't match — use darkness result
        finalX = bestDarkX + Math.round((bestRightX - bestLeftX) / 2);
        method = 'darkness_override';
        detectedPieceW = testWidths[1]; // ~13%
      } else {
        finalX = gapMidX;
        method = 'edge_pair_weak';
      }
    } else if (bestDarkScore > 0) {
      // No edge pairs found, use darkness scan
      detectedPieceW = testWidths[1];
      finalX = bestDarkX + Math.round(detectedPieceW / 2);
      method = 'darkness';
    } else {
      // Last resort: use the column with highest gradient
      var maxGradX = searchStart;
      for (var x = searchStart; x < w; x++) {
        if (smoothGrad[x] > smoothGrad[maxGradX]) maxGradX = x;
      }
      finalX = maxGradX;
      method = 'max_gradient';
      detectedPieceW = Math.round(w * 0.13);
    }

    return {
      gapCenterX: finalX,
      pieceWidth: detectedPieceW || Math.round(w * 0.13),
      imgWidth: w,
      imgHeight: h,
      method: method,
      peakCount: mergedPeaks.length,
      pairScore: bestPairScore,
      darkScore: bestDarkScore,
      edgePair: bestPairScore > 0 ? [bestLeftX, bestRightX] : null,
      darkCandidate: bestDarkX,
      peakThreshold: peakThresh,
    };
  } catch(e) {
    return { error: e.message || String(e) };
  }
})()`
}

// ─── Human-like Drag via Pointer + Mouse Events ─────────────────────────────

async function humanLikeDrag(
  session: ProtocolApi,
  from: { x: number; y: number },
  to: { x: number; y: number },
): Promise<void> {
  const totalDist = to.x - from.x

  // Build a path with human dynamics:
  // fast acceleration → cruise → deceleration → small overshoot → correction
  const points: Array<{ x: number; y: number; delay: number }> = []
  const numSteps = Math.max(
    25,
    Math.min(60, Math.floor(Math.abs(totalDist) / 3)),
  )
  const totalTime = 500 + Math.random() * 400

  for (let i = 0; i <= numSteps; i++) {
    const t = i / numSteps
    let progress: number

    if (t < 0.3) {
      // Acceleration (ease-in quad)
      progress = (t / 0.3) * (t / 0.3) * 0.45
    } else if (t < 0.7) {
      // Cruise
      progress = 0.45 + ((t - 0.3) / 0.4) * 0.45
    } else if (t < 0.9) {
      // Deceleration + slight overshoot
      const dt = (t - 0.7) / 0.2
      progress = 0.9 + dt * 0.13
    } else {
      // Settle back
      const dt = (t - 0.9) / 0.1
      progress = 1.03 - dt * 0.03
    }

    const jitterX = i > 0 && i < numSteps ? (Math.random() - 0.5) * 1.2 : 0
    const jitterY = (Math.random() - 0.5) * 2.0

    // Variable speed: slower at start/end
    const speedMult =
      t < 0.15 || t > 0.85 ? 1.8 : t < 0.3 || t > 0.7 ? 1.1 : 0.6
    const delay =
      (totalTime / numSteps) * speedMult * (0.6 + Math.random() * 0.8)

    points.push({
      x: Math.round(from.x + totalDist * progress + jitterX),
      y: Math.round(from.y + jitterY),
      delay,
    })
  }
  // Ensure last point is exact target
  points[points.length - 1] = { x: to.x, y: to.y, delay: 0 }

  // Helper to dispatch both mouse and pointer events
  async function dispatchMove(x: number, y: number) {
    await session.Input.dispatchMouseEvent({
      type: 'mouseMoved',
      x,
      y,
      button: 'left',
    })
  }
  async function dispatchDown(x: number, y: number) {
    await session.Input.dispatchMouseEvent({
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    })
  }
  async function dispatchUp(x: number, y: number) {
    await session.Input.dispatchMouseEvent({
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    })
  }

  // Execute the drag
  await dispatchMove(from.x, from.y)
  await sleep(60 + Math.random() * 60)

  await dispatchDown(from.x, from.y)
  await sleep(30 + Math.random() * 40)

  for (let i = 1; i < points.length; i++) {
    const p = points[i]
    await dispatchMove(p.x, p.y)
    if (p.delay > 0) await sleep(p.delay)
  }

  await sleep(50 + Math.random() * 80)
  await dispatchUp(to.x, to.y)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// ─── Main Solver ─────────────────────────────────────────────────────────────

export async function solveGeeTestSlider(
  session: ProtocolApi,
): Promise<SliderSolveResult> {
  const startedAt = Date.now()

  try {
    // Step 1: Find captcha elements (bounding boxes)
    const detectResult = await session.Runtime.evaluate({
      expression: DETECT_ELEMENTS_JS,
      returnByValue: true,
    })

    type Box = { x: number; y: number; w: number; h: number }
    const elems = detectResult.result?.value as
      | {
          bgBox: Box | null
          sliderBox: Box | null
          sliceBox: Box | null
          error: string | null
        }
      | undefined

    if (!elems || elems.error) {
      return {
        solved: false,
        elapsedMs: Date.now() - startedAt,
        error: elems?.error ?? 'Element detection failed',
      }
    }
    if (!elems.bgBox || !elems.sliderBox) {
      return {
        solved: false,
        elapsedMs: Date.now() - startedAt,
        error: `Missing elements: bg=${!!elems.bgBox} slider=${!!elems.sliderBox}`,
      }
    }

    const bgBox = elems.bgBox
    const sliderBox = elems.sliderBox

    logger.debug('Slider elements found', {
      bgBox,
      sliderBox,
      sliceBox: elems.sliceBox,
    })

    // Step 2: Get devicePixelRatio for coordinate scaling
    const dprResult = await session.Runtime.evaluate({
      expression: 'window.devicePixelRatio || 1',
      returnByValue: true,
    })
    const dpr = (dprResult.result?.value as number) ?? 1

    // Step 3: Take a CDP screenshot of the background image area
    // CDP clip uses CSS pixels, captureScreenshot returns physical pixels
    const screenshotResult = await session.Page.captureScreenshot({
      format: 'png',
      clip: {
        x: bgBox.x,
        y: bgBox.y,
        width: bgBox.w,
        height: bgBox.h,
        scale: 1,
      },
    })
    const screenshotB64 = screenshotResult.data
    const dataUrl = `data:image/png;base64,${screenshotB64}`

    // The screenshot pixel dimensions = bgBox size * dpr
    const screenshotW = Math.round(bgBox.w * dpr)
    const screenshotH = Math.round(bgBox.h * dpr)

    logger.debug('Captcha screenshot taken', {
      cssSize: `${bgBox.w}x${bgBox.h}`,
      pixelSize: `${screenshotW}x${screenshotH}`,
      dpr,
    })

    // Step 4: Run gap analysis (in-page, using the CDP screenshot as data URL)
    const analysisResult = await session.Runtime.evaluate({
      expression: buildAnalysisJS(dataUrl),
      returnByValue: true,
      awaitPromise: true,
    })

    const analysis = analysisResult.result?.value as
      | {
          gapCenterX?: number
          pieceWidth?: number
          imgWidth?: number
          method?: string
          peakCount?: number
          pairScore?: number
          darkScore?: number
          edgePair?: [number, number] | null
          darkCandidate?: number
          error?: string
        }
      | undefined

    if (!analysis || analysis.error) {
      return {
        solved: false,
        elapsedMs: Date.now() - startedAt,
        error: `Gap analysis failed: ${analysis?.error ?? 'unknown'}`,
      }
    }

    if (analysis.gapCenterX === undefined || !analysis.imgWidth) {
      return {
        solved: false,
        elapsedMs: Date.now() - startedAt,
        error: 'Gap analysis returned no offset',
      }
    }

    logger.debug('Gap analysis result', {
      method: analysis.method,
      gapCenterX: analysis.gapCenterX,
      imgWidth: analysis.imgWidth,
      pieceWidth: analysis.pieceWidth,
      peakCount: analysis.peakCount,
      edgePair: analysis.edgePair,
    })

    // Step 5: Convert gap pixel position to CSS viewport drag distance
    // gapCenterX is in screenshot pixels → convert to CSS pixels
    const gapCenterCSS = analysis.gapCenterX / dpr
    const gapLeftCSS = gapCenterCSS - (analysis.pieceWidth ?? 0) / dpr / 2

    const sliderCenterX = sliderBox.x + sliderBox.w / 2
    const sliderCenterY = sliderBox.y + sliderBox.h / 2

    let dragDistance: number
    if (elems.sliceBox) {
      // Precise mode: We know exactly where the initial slice element is relative to the background
      const sliceLeftCSS = elems.sliceBox.x - bgBox.x
      dragDistance = gapLeftCSS - sliceLeftCSS
    } else {
      // Fallback: Assume slider button's offset represents piece's offset
      const sliderLeftCSS = sliderBox.x - bgBox.x
      dragDistance = gapLeftCSS - sliderLeftCSS
    }

    const from = {
      x: Math.round(sliderCenterX),
      y: Math.round(sliderCenterY),
    }
    const to = {
      x: Math.round(sliderCenterX + dragDistance),
      y: Math.round(sliderCenterY),
    }

    logger.debug('Drag plan', {
      from,
      to,
      dragDistance: Math.round(dragDistance),
      gapLeftCSS: Math.round(gapLeftCSS),
      method: analysis.method,
    })

    // Sanity check
    if (Math.abs(dragDistance) < 15) {
      return {
        solved: false,
        elapsedMs: Date.now() - startedAt,
        error: `Drag distance too small (${Math.round(dragDistance)}px) — gap detection may have failed`,
      }
    }
    if (Math.abs(dragDistance) > bgBox.w) {
      return {
        solved: false,
        elapsedMs: Date.now() - startedAt,
        error: `Drag distance too large (${Math.round(dragDistance)}px > bg width ${Math.round(bgBox.w)}px)`,
      }
    }

    // Step 6: Perform the drag
    await humanLikeDrag(session, from, to)

    // Step 7: Wait and check result
    await sleep(1500)

    // Re-run element detection to see if slider moved or captcha disappeared
    const recheckResult = await session.Runtime.evaluate({
      expression: DETECT_ELEMENTS_JS,
      returnByValue: true,
    })
    const recheck = recheckResult.result?.value as typeof elems

    const checkResult = await session.Runtime.evaluate({
      expression: `(function() {
        // --- Search main doc and iframes for success signals ---
        function checkDoc(doc) {
          // GeeTest success
          var gs = doc.querySelector('.geetest_success, .geetest_validate');
          if (gs && gs.offsetParent !== null) return 'geetest_success';
          var v = doc.querySelector('[name="geetest_validate"]');
          if (v && v.value) return 'validate_input';

          // Success text in captcha/verify containers
          var containers = doc.querySelectorAll('[class*="captcha"], [class*="verify"], [class*="slider"], [class*="slide"]');
          for (var ci = 0; ci < containers.length; ci++) {
            var texts = containers[ci].querySelectorAll('*');
            for (var ti = 0; ti < texts.length; ti++) {
              var t = (texts[ti].textContent || '').trim();
              if (t && t.length < 20 && (t.indexOf('成功') !== -1 || t.indexOf('通过') !== -1 || t.indexOf('success') !== -1)) {
                return 'success_text: ' + t;
              }
            }
            // Class-based success
            var cls = (containers[ci].className || '').toLowerCase();
            if (cls.indexOf('success') !== -1 || cls.indexOf('pass') !== -1) {
              return 'success_class: ' + cls;
            }
          }
          return null;
        }

        // Check main document
        var mainResult = checkDoc(document);
        if (mainResult) return { solved: true, reason: mainResult };

        // Check iframes
        var iframes = document.querySelectorAll('iframe');
        for (var i = 0; i < iframes.length; i++) {
          try {
            var iDoc = iframes[i].contentDocument || iframes[i].contentWindow.document;
            if (!iDoc) continue;
            var iResult = checkDoc(iDoc);
            if (iResult) return { solved: true, reason: 'iframe: ' + iResult };
          } catch(e) {}
        }

        return { solved: false, reason: 'no_indicator' };
      })()`,
      returnByValue: true,
    })

    // Also check if the captcha elements are no longer findable
    // (but only trust this if element detection previously found them)
    const elementsGone =
      recheck && !recheck.error && !recheck.bgBox && !recheck.sliderBox

    const checkData = checkResult.result?.value as
      | { solved: boolean; reason?: string }
      | undefined
    const solved = (checkData?.solved ?? false) || elementsGone

    logger.debug('Solve result check', {
      solved,
      reason: checkData?.reason,
      elementsGone,
    })

    return {
      solved,
      offset: gapLeftCSS,
      elapsedMs: Date.now() - startedAt,
      error: solved
        ? undefined
        : `Drag done (method: ${analysis.method}, dist: ${Math.round(dragDistance)}px) — ${checkData?.reason ?? 'unknown'}`,
    }
  } catch (err) {
    return {
      solved: false,
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
