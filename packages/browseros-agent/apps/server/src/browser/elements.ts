import type { ProtocolApi } from '@browseros/cdp-protocol/protocol-api'

function quadCenter(q: number[]): { x: number; y: number } {
  const x = ((q[0] ?? 0) + (q[2] ?? 0) + (q[4] ?? 0) + (q[6] ?? 0)) / 4
  const y = ((q[1] ?? 0) + (q[3] ?? 0) + (q[5] ?? 0) + (q[7] ?? 0)) / 4
  return { x, y }
}

/** 3-tier fallback: getContentQuads -> getBoxModel -> getBoundingClientRect */
export async function getElementCenter(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ x: number; y: number }> {
  try {
    const quadsResult = await session.DOM.getContentQuads({ backendNodeId })
    if (quadsResult.quads?.length) {
      const q = quadsResult.quads[0] as unknown as number[]
      if (q && q.length >= 8) return quadCenter(q)
    }
  } catch {
    // fall through
  }

  try {
    const boxResult = await session.DOM.getBoxModel({ backendNodeId })
    const content = boxResult.model?.content as unknown as number[] | undefined
    if (content && content.length >= 8) return quadCenter(content)
  } catch {
    // fall through
  }

  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId) {
    throw new Error(
      'Could not resolve element — it may have been removed from the page.',
    )
  }

  const boundsResult = await session.Runtime.callFunctionOn({
    functionDeclaration:
      'function(){var r=this.getBoundingClientRect();return{x:r.left,y:r.top,w:r.width,h:r.height}}',
    objectId,
    returnByValue: true,
  })

  const rect = boundsResult.result?.value as
    | { x: number; y: number; w: number; h: number }
    | undefined
  if (!rect) throw new Error('Could not get element bounds.')
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
}

export async function scrollIntoView(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  try {
    await session.DOM.scrollIntoViewIfNeeded({ backendNodeId })
    // Wait for scroll animation to settle and layout to stabilize
    await session.Runtime.evaluate({
      expression: `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`,
      awaitPromise: true,
      returnByValue: true,
    })
  } catch {
    // not critical
  }
}

/**
 * Check whether the element at (x, y) is the target or a descendant of it.
 * Returns { hit: true } if target is at point, or { hit: false, tagName, text }
 * describing what is actually covering that point.
 */
export async function isElementAtPoint(
  session: ProtocolApi,
  backendNodeId: number,
  x: number,
  y: number,
): Promise<{ hit: boolean; tagName?: string; text?: string }> {
  try {
    const resolved = await session.DOM.resolveNode({ backendNodeId })
    if (!resolved.object?.objectId) return { hit: false }

    const result = await session.Runtime.callFunctionOn({
      objectId: resolved.object.objectId,
      functionDeclaration: `function(px, py) {
        var top = document.elementFromPoint(px, py);
        if (!top) return { hit: false, tagName: 'none', text: '' };
        if (this === top || this.contains(top) || top.contains(this))
          return { hit: true };
        return {
          hit: false,
          tagName: top.tagName.toLowerCase(),
          text: (top.textContent || '').trim().slice(0, 60)
        };
      }`,
      arguments: [{ value: x }, { value: y }],
      returnByValue: true,
    })

    return (
      (result.result?.value as {
        hit: boolean
        tagName?: string
        text?: string
      }) ?? { hit: false }
    )
  } catch {
    // If we can't check, assume it's fine
    return { hit: true }
  }
}

/**
 * Find a visible, non-occluded point within the element's bounding rect.
 * Tries center first, then samples a grid of points.
 * Returns null if no unoccluded point is found.
 */
export async function findClickablePoint(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<{ x: number; y: number } | null> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  if (!resolved.object?.objectId) return null

  const result = await session.Runtime.callFunctionOn({
    objectId: resolved.object.objectId,
    functionDeclaration: `function() {
      var rect = this.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      var self = this;
      // Try center first
      var points = [
        { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      ];
      // Then try a 3x3 grid with 20% inset
      var insetX = rect.width * 0.2;
      var insetY = rect.height * 0.2;
      for (var gy = 0; gy < 3; gy++) {
        for (var gx = 0; gx < 3; gx++) {
          points.push({
            x: rect.left + insetX + (rect.width - 2 * insetX) * gx / 2,
            y: rect.top + insetY + (rect.height - 2 * insetY) * gy / 2,
          });
        }
      }
      for (var i = 0; i < points.length; i++) {
        var p = points[i];
        var el = document.elementFromPoint(p.x, p.y);
        if (el && (self === el || self.contains(el) || el.contains(self))) {
          return { x: p.x, y: p.y };
        }
      }
      return null;
    }`,
    returnByValue: true,
  })

  return (result.result?.value as { x: number; y: number } | null) ?? null
}

export async function focusElement(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  const pushResult = await session.DOM.pushNodesByBackendIdsToFrontend({
    backendNodeIds: [backendNodeId],
  })
  await session.DOM.focus({ nodeId: pushResult.nodeIds[0] })
}

/**
 * Synthetic JS click that dispatches the full pointer/mouse event sequence
 * to maximize framework compatibility (React, Vue, etc. listen for these).
 */
export async function jsClick(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<void> {
  const objectId = await resolveObjectId(session, backendNodeId)
  await session.Runtime.callFunctionOn({
    functionDeclaration: `function() {
      var rect = this.getBoundingClientRect();
      var cx = rect.left + rect.width / 2;
      var cy = rect.top + rect.height / 2;
      var opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0 };
      this.dispatchEvent(new PointerEvent('pointerdown', opts));
      this.dispatchEvent(new MouseEvent('mousedown', opts));
      this.dispatchEvent(new PointerEvent('pointerup', opts));
      this.dispatchEvent(new MouseEvent('mouseup', opts));
      this.dispatchEvent(new MouseEvent('click', opts));
    }`,
    objectId,
  })
}

export async function resolveObjectId(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<string> {
  const resolved = await session.DOM.resolveNode({ backendNodeId })
  const objectId = resolved.object?.objectId
  if (!objectId)
    throw new Error('Element not found in DOM. Take a new snapshot.')
  return objectId
}

/** Read the current value/textContent of an input, textarea, or contenteditable element. */
export async function getInputValue(
  session: ProtocolApi,
  backendNodeId: number,
): Promise<string> {
  try {
    const value = await callOnElement(
      session,
      backendNodeId,
      'function(){return this.value??this.textContent??""}',
    )
    return (value as string) ?? ''
  } catch {
    return ''
  }
}

export async function callOnElement(
  session: ProtocolApi,
  backendNodeId: number,
  fn: string,
  args?: unknown[],
): Promise<unknown> {
  const objectId = await resolveObjectId(session, backendNodeId)
  const result = await session.Runtime.callFunctionOn({
    functionDeclaration: fn,
    objectId,
    returnByValue: true,
    ...(args && {
      arguments: args.map((v) => ({ value: v })),
    }),
  })
  return result.result?.value
}
