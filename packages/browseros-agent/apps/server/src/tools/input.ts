import { z } from 'zod'
import type { WaitForResult } from '../browser/browser'
import {
  actionExpectSchema,
  describeActionExpect,
  withDefaultExpectElement,
} from './action-expect'
import { defineTool } from './framework'

const pageParam = z.number().describe('Page ID (from list_pages)')
const elementParam = z
  .number()
  .describe('Element ID from snapshot (the number in [N])')
const retriesParam = z
  .number()
  .int()
  .min(0)
  .max(2)
  .default(0)
  .describe('Number of extra action attempts if verification fails')
const verifiedStateSchema = {
  verified: z.boolean(),
  attempts: z.number(),
  target: z.string(),
  matchedBy: z.string().optional(),
  elapsedMs: z.number(),
  finalUrl: z.string(),
  finalTitle: z.string(),
  observedValue: z.union([z.string(), z.boolean(), z.null()]).optional(),
}

function verificationData(
  verified: boolean,
  attempts: number,
  waitResult: {
    target: string
    matchedBy?: string
    elapsedMs: number
    finalUrl: string
    finalTitle: string
    observedValue?: string | boolean | null
  },
): Record<string, unknown> {
  return {
    verified,
    attempts,
    target: waitResult.target,
    matchedBy: waitResult.matchedBy,
    elapsedMs: waitResult.elapsedMs,
    finalUrl: waitResult.finalUrl,
    finalTitle: waitResult.finalTitle,
    observedValue: waitResult.observedValue,
  }
}

async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function emptyWaitResult(
  target: string,
  url: string,
  title: string,
): WaitForResult {
  return {
    matched: false,
    target,
    elapsedMs: 0,
    finalUrl: url,
    finalTitle: title,
  }
}

export const click = defineTool({
  name: 'click',
  description: 'Click an element by its ID from the last snapshot',
  input: z.object({
    page: pageParam,
    element: elementParam,
    button: z
      .enum(['left', 'right', 'middle'])
      .default('left')
      .describe('Mouse button'),
    clickCount: z
      .number()
      .default(1)
      .describe('Number of clicks (2 for double-click)'),
  }),
  output: z.object({
    action: z.literal('click'),
    page: z.number(),
    element: z.number(),
    button: z.enum(['left', 'right', 'middle']),
    clickCount: z.number(),
  }),
  handler: async (args, ctx, response) => {
    let coords: { x: number; y: number } | undefined
    try {
      coords = await ctx.browser.click(args.page, args.element, {
        button: args.button,
        clickCount: args.clickCount,
      })
    } catch {
      response.error(
        `Element [${args.element}] is no longer in the DOM. The page may have changed — take a new snapshot.`,
      )
      response.includeSnapshot(args.page)
      return
    }
    const coordText = coords
      ? ` at (${Math.round(coords.x)}, ${Math.round(coords.y)})`
      : ''
    response.text(`Clicked [${args.element}]${coordText}`)
    response.data({
      action: 'click',
      page: args.page,
      element: args.element,
      button: args.button,
      clickCount: args.clickCount,
    })
    response.includeSnapshot(args.page)
  },
})

export const click_at = defineTool({
  name: 'click_at',
  description: 'Click at specific page coordinates',
  input: z.object({
    page: pageParam,
    x: z.number().describe('X coordinate'),
    y: z.number().describe('Y coordinate'),
    button: z
      .enum(['left', 'right', 'middle'])
      .default('left')
      .describe('Mouse button'),
    clickCount: z.number().default(1).describe('Number of clicks'),
  }),
  output: z.object({
    action: z.literal('click_at'),
    page: z.number(),
    x: z.number(),
    y: z.number(),
    button: z.enum(['left', 'right', 'middle']),
    clickCount: z.number(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.clickAt(args.page, args.x, args.y, {
      button: args.button,
      clickCount: args.clickCount,
    })
    response.text(`Clicked at (${args.x}, ${args.y})`)
    response.data({
      action: 'click_at',
      page: args.page,
      x: args.x,
      y: args.y,
      button: args.button,
      clickCount: args.clickCount,
    })
    response.includeSnapshot(args.page)
  },
})

export const hover_at = defineTool({
  name: 'hover_at',
  description: 'Hover at specific page coordinates',
  input: z.object({
    page: pageParam,
    x: z.number().describe('X coordinate'),
    y: z.number().describe('Y coordinate'),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.hoverAt(args.page, args.x, args.y)
    response.text(`Hovered at (${args.x}, ${args.y})`)
    response.includeSnapshot(args.page)
  },
})

export const type_at = defineTool({
  name: 'type_at',
  description:
    'Click at specific coordinates then type text. Use for typing into inputs at known positions.',
  input: z.object({
    page: pageParam,
    x: z.number().describe('X coordinate to click before typing'),
    y: z.number().describe('Y coordinate to click before typing'),
    text: z.string().describe('Text to type'),
    clear: z.boolean().default(false).describe('Clear field before typing'),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.typeAt(args.page, args.x, args.y, args.text, args.clear)
    response.text(`Typed ${args.text.length} chars at (${args.x}, ${args.y})`)
    response.includeSnapshot(args.page)
  },
})

export const drag_at = defineTool({
  name: 'drag_at',
  description: 'Drag from one coordinate to another',
  input: z.object({
    page: pageParam,
    startX: z.number().describe('Start X coordinate'),
    startY: z.number().describe('Start Y coordinate'),
    endX: z.number().describe('End X coordinate'),
    endY: z.number().describe('End Y coordinate'),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.dragAt(
      args.page,
      { x: args.startX, y: args.startY },
      { x: args.endX, y: args.endY },
    )
    response.text(
      `Dragged from (${args.startX}, ${args.startY}) to (${args.endX}, ${args.endY})`,
    )
    response.includeSnapshot(args.page)
  },
})

export const hover = defineTool({
  name: 'hover',
  description: 'Hover over an element by its ID',
  input: z.object({
    page: pageParam,
    element: elementParam,
  }),
  output: z.object({
    action: z.literal('hover'),
    page: z.number(),
    element: z.number(),
  }),
  handler: async (args, ctx, response) => {
    const coords = await ctx.browser.hover(args.page, args.element)
    response.text(
      `Hovered over [${args.element}] at (${Math.round(coords.x)}, ${Math.round(coords.y)})`,
    )
    response.data({ action: 'hover', page: args.page, element: args.element })
  },
})

export const clear = defineTool({
  name: 'clear',
  description: 'Clear the text content of an input or textarea element',
  input: z.object({
    page: pageParam,
    element: elementParam,
  }),
  output: z.object({
    action: z.literal('clear'),
    page: z.number(),
    element: z.number(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.fill(args.page, args.element, '', true)
    response.text(`Cleared [${args.element}]`)
    response.data({ action: 'clear', page: args.page, element: args.element })
    response.includeSnapshot(args.page)
  },
})

export const fill = defineTool({
  name: 'fill',
  description:
    'Type text into an input or textarea element. Focuses the element, optionally clears existing text, then types character by character.',
  input: z.object({
    page: pageParam,
    element: elementParam,
    text: z.string().describe('Text to type'),
    clear: z
      .boolean()
      .default(true)
      .describe('Clear existing text before typing'),
  }),
  output: z.object({
    action: z.literal('fill'),
    page: z.number(),
    element: z.number(),
    textLength: z.number(),
    clear: z.boolean(),
  }),
  handler: async (args, ctx, response) => {
    const coords = await ctx.browser.fill(
      args.page,
      args.element,
      args.text,
      args.clear,
    )
    const coordText = coords
      ? ` at (${Math.round(coords.x)}, ${Math.round(coords.y)})`
      : ''
    response.text(
      `Typed ${args.text.length} characters into [${args.element}]${coordText}`,
    )
    response.data({
      action: 'fill',
      page: args.page,
      element: args.element,
      textLength: args.text.length,
      clear: args.clear,
    })
    response.includeSnapshot(args.page)
  },
})

export const click_and_wait = defineTool({
  name: 'click_and_wait',
  description:
    'Click an element, then wait until a required postcondition is satisfied before reporting success.',
  input: z.object({
    page: pageParam,
    element: elementParam,
    expect: actionExpectSchema.describe('Postcondition that defines success'),
    button: z
      .enum(['left', 'right', 'middle'])
      .default('left')
      .describe('Mouse button'),
    clickCount: z
      .number()
      .default(1)
      .describe('Number of clicks (2 for double-click)'),
    retries: retriesParam,
  }),
  output: z.object({
    action: z.literal('click_and_wait'),
    page: z.number(),
    element: z.number(),
    button: z.enum(['left', 'right', 'middle']),
    clickCount: z.number(),
    mode: z.enum(['pointer', 'synthetic']),
    ...verifiedStateSchema,
  }),
  handler: async (args, ctx, response) => {
    const retries = args.retries ?? 0
    const baseline = await ctx.browser.getPageState(args.page)
    let attempts = 0
    let mode: 'pointer' | 'synthetic' = 'pointer'
    let waitResult = emptyWaitResult(
      describeActionExpect(args.expect),
      baseline.url,
      baseline.title,
    )

    for (let attempt = 0; attempt <= retries; attempt++) {
      attempts = attempt + 1
      let coords: { x: number; y: number } | undefined
      try {
        coords = await ctx.browser.click(args.page, args.element, {
          button: args.button,
          clickCount: args.clickCount,
        })
      } catch {
        // Element may have been removed from DOM (stale snapshot)
        if (attempt < retries) {
          await pause(250)
          continue
        }
        response.error(
          `Element [${args.element}] is no longer in the DOM. Take a new snapshot and retry.`,
        )
        response.includeSnapshot(args.page)
        return
      }
      mode = coords ? 'pointer' : 'synthetic'
      waitResult = await ctx.browser.waitFor(args.page, args.expect, {
        baselineUrl: baseline.url,
        baselineTitle: baseline.title,
      })
      if (waitResult.matched) {
        const coordText = coords
          ? ` at (${Math.round(coords.x)}, ${Math.round(coords.y)})`
          : ''
        response.text(
          `Clicked [${args.element}]${coordText} and verified ${waitResult.matchedBy ?? waitResult.target}.`,
        )
        response.data({
          action: 'click_and_wait',
          page: args.page,
          element: args.element,
          button: args.button ?? 'left',
          clickCount: args.clickCount ?? 1,
          mode,
          ...verificationData(true, attempts, waitResult),
        })
        response.includeSnapshot(args.page)
        return
      }
      if (attempt < retries) await pause(250)
    }

    response.data({
      action: 'click_and_wait',
      page: args.page,
      element: args.element,
      button: args.button ?? 'left',
      clickCount: args.clickCount ?? 1,
      mode,
      ...verificationData(false, attempts, waitResult),
    })
    response.error(
      `Clicked [${args.element}] but did not verify ${waitResult.target} after ${attempts} attempt(s).`,
    )
    response.includeSnapshot(args.page)
  },
})

export const fill_and_verify = defineTool({
  name: 'fill_and_verify',
  description:
    'Fill an input, then verify the expected page state. Defaults to reading the input value back.',
  input: z.object({
    page: pageParam,
    element: elementParam,
    text: z.string().describe('Text to type'),
    clear: z
      .boolean()
      .default(true)
      .describe('Clear existing text before typing'),
    expect: actionExpectSchema
      .optional()
      .describe(
        'Optional postcondition. Defaults to valueEquals for the same element.',
      ),
    retries: retriesParam,
    fallbackPolicy: z
      .enum(['none', 'dom_setter'])
      .default('dom_setter')
      .describe('Fallback if keyboard entry did not stick'),
  }),
  output: z.object({
    action: z.literal('fill_and_verify'),
    page: z.number(),
    element: z.number(),
    textLength: z.number(),
    clear: z.boolean(),
    mode: z.enum(['keyboard', 'dom_setter']),
    ...verifiedStateSchema,
  }),
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: fill_and_verify has keyboard + dom_setter fallback with retry logic
  handler: async (args, ctx, response) => {
    if (!args.expect && args.clear === false) {
      response.error(
        'fill_and_verify requires an explicit expect when clear is false.',
      )
      return
    }

    const retries = args.retries ?? 0
    const fallbackPolicy = args.fallbackPolicy ?? 'dom_setter'
    const expect = withDefaultExpectElement(
      args.expect ?? {
        kind: 'valueEquals',
        value: args.text,
      },
      args.element,
    )
    const baseline = await ctx.browser.getPageState(args.page)
    let attempts = 0
    let mode: 'keyboard' | 'dom_setter' = 'keyboard'
    let waitResult = emptyWaitResult(
      describeActionExpect(expect),
      baseline.url,
      baseline.title,
    )

    for (let attempt = 0; attempt <= retries; attempt++) {
      attempts = attempt + 1
      try {
        await ctx.browser.fill(args.page, args.element, args.text, args.clear)
      } catch {
        // Element may have been removed from DOM (stale snapshot)
        if (attempt < retries) {
          await pause(250)
          continue
        }
        response.error(
          `Element [${args.element}] is no longer in the DOM. Take a new snapshot and retry.`,
        )
        response.includeSnapshot(args.page)
        return
      }
      waitResult = await ctx.browser.waitFor(args.page, expect, {
        baselineUrl: baseline.url,
        baselineTitle: baseline.title,
      })
      if (waitResult.matched) {
        response.text(
          `Filled [${args.element}] and verified ${waitResult.matchedBy ?? waitResult.target}.`,
        )
        response.data({
          action: 'fill_and_verify',
          page: args.page,
          element: args.element,
          textLength: args.text.length,
          clear: args.clear ?? true,
          mode,
          ...verificationData(true, attempts, waitResult),
        })
        response.includeSnapshot(args.page)
        return
      }

      if (fallbackPolicy === 'dom_setter') {
        attempts += 1
        mode = 'dom_setter'
        try {
          await ctx.browser.setElementValue(args.page, args.element, args.text)
        } catch {
          // Element stale for DOM setter too — skip to next retry
          if (attempt < retries) {
            mode = 'keyboard'
            await pause(250)
            continue
          }
          break
        }
        waitResult = await ctx.browser.waitFor(args.page, expect, {
          baselineUrl: baseline.url,
          baselineTitle: baseline.title,
        })
        if (waitResult.matched) {
          response.text(
            `Filled [${args.element}] and verified ${waitResult.matchedBy ?? waitResult.target} via DOM setter fallback.`,
          )
          response.data({
            action: 'fill_and_verify',
            page: args.page,
            element: args.element,
            textLength: args.text.length,
            clear: args.clear ?? true,
            mode,
            ...verificationData(true, attempts, waitResult),
          })
          response.includeSnapshot(args.page)
          return
        }
      }

      if (attempt < retries) {
        mode = 'keyboard'
        await pause(250)
      }
    }

    response.data({
      action: 'fill_and_verify',
      page: args.page,
      element: args.element,
      textLength: args.text.length,
      clear: args.clear ?? true,
      mode,
      ...verificationData(false, attempts, waitResult),
    })
    response.error(
      `Filled [${args.element}] but did not verify ${waitResult.target} after ${attempts} attempt(s).`,
    )
    response.includeSnapshot(args.page)
  },
})

export const press_key_and_wait = defineTool({
  name: 'press_key_and_wait',
  description:
    'Press a key or key combo, then wait until the expected page state change happens.',
  input: z.object({
    page: pageParam,
    key: z
      .string()
      .describe("Key or combo like 'Enter', 'Control+A', 'ArrowDown'"),
    expect: actionExpectSchema.describe('Postcondition that defines success'),
    retries: retriesParam,
  }),
  output: z.object({
    action: z.literal('press_key_and_wait'),
    page: z.number(),
    key: z.string(),
    ...verifiedStateSchema,
  }),
  handler: async (args, ctx, response) => {
    const retries = args.retries ?? 0
    const baseline = await ctx.browser.getPageState(args.page)
    let attempts = 0
    let waitResult = emptyWaitResult(
      describeActionExpect(args.expect),
      baseline.url,
      baseline.title,
    )

    for (let attempt = 0; attempt <= retries; attempt++) {
      attempts = attempt + 1
      await ctx.browser.pressKey(args.page, args.key)
      waitResult = await ctx.browser.waitFor(args.page, args.expect, {
        baselineUrl: baseline.url,
        baselineTitle: baseline.title,
      })
      if (waitResult.matched) {
        response.text(
          `Pressed ${args.key} and verified ${waitResult.matchedBy ?? waitResult.target}.`,
        )
        response.data({
          action: 'press_key_and_wait',
          page: args.page,
          key: args.key,
          ...verificationData(true, attempts, waitResult),
        })
        response.includeSnapshot(args.page)
        return
      }
      if (attempt < retries) await pause(250)
    }

    response.data({
      action: 'press_key_and_wait',
      page: args.page,
      key: args.key,
      ...verificationData(false, attempts, waitResult),
    })
    response.error(
      `Pressed ${args.key} but did not verify ${waitResult.target} after ${attempts} attempt(s).`,
    )
    response.includeSnapshot(args.page)
  },
})

export const press_key = defineTool({
  name: 'press_key',
  description:
    "Press a key or key combination (e.g. 'Enter', 'Escape', 'Control+A', 'Meta+Shift+P'). Sent to the currently focused element.",
  input: z.object({
    page: pageParam,
    key: z
      .string()
      .describe("Key or combo like 'Enter', 'Control+A', 'ArrowDown'"),
  }),
  output: z.object({
    action: z.literal('press_key'),
    page: z.number(),
    key: z.string(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.pressKey(args.page, args.key)
    response.text(`Pressed ${args.key}`)
    response.data({ action: 'press_key', page: args.page, key: args.key })
  },
})

export const drag = defineTool({
  name: 'drag',
  description:
    'Drag from one element to another element or to specific coordinates',
  input: z.object({
    page: pageParam,
    sourceElement: elementParam.describe('Element ID to drag from'),
    targetElement: z.number().optional().describe('Element ID to drag to'),
    targetX: z
      .number()
      .optional()
      .describe('Target X coordinate (if not using targetElement)'),
    targetY: z
      .number()
      .optional()
      .describe('Target Y coordinate (if not using targetElement)'),
  }),
  output: z.object({
    action: z.literal('drag'),
    page: z.number(),
    sourceElement: z.number(),
    targetElement: z.number().optional(),
    targetX: z.number().optional(),
    targetY: z.number().optional(),
  }),
  handler: async (args, ctx, response) => {
    const coords = await ctx.browser.drag(args.page, args.sourceElement, {
      element: args.targetElement,
      x: args.targetX,
      y: args.targetY,
    })
    const target =
      args.targetElement !== undefined
        ? `[${args.targetElement}]`
        : `(${args.targetX}, ${args.targetY})`
    response.text(
      `Dragged [${args.sourceElement}] (${Math.round(coords.from.x)}, ${Math.round(coords.from.y)}) \u2192 ${target} (${Math.round(coords.to.x)}, ${Math.round(coords.to.y)})`,
    )
    response.data({
      action: 'drag',
      page: args.page,
      sourceElement: args.sourceElement,
      targetElement: args.targetElement,
      targetX: args.targetX,
      targetY: args.targetY,
    })
    response.includeSnapshot(args.page)
  },
})

export const scroll = defineTool({
  name: 'scroll',
  description: 'Scroll the page or a specific element',
  input: z.object({
    page: pageParam,
    direction: z
      .enum(['up', 'down', 'left', 'right'])
      .default('down')
      .describe('Scroll direction'),
    amount: z.number().default(3).describe('Number of scroll ticks'),
    element: z
      .number()
      .optional()
      .describe('Element ID to scroll at (scrolls page center if omitted)'),
  }),
  output: z.object({
    action: z.literal('scroll'),
    page: z.number(),
    direction: z.enum(['up', 'down', 'left', 'right']),
    amount: z.number(),
    element: z.number().optional(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.scroll(
      args.page,
      args.direction,
      args.amount,
      args.element,
    )
    response.text(`Scrolled ${args.direction} by ${args.amount}`)
    response.data({
      action: 'scroll',
      page: args.page,
      direction: args.direction,
      amount: args.amount,
      element: args.element,
    })
  },
})

export const handle_dialog = defineTool({
  name: 'handle_dialog',
  description: 'Accept or dismiss a JavaScript dialog (alert, confirm, prompt)',
  input: z.object({
    page: pageParam,
    accept: z.boolean().describe('true to accept, false to dismiss'),
    promptText: z
      .string()
      .optional()
      .describe('Text to enter for prompt dialogs'),
  }),
  output: z.object({
    action: z.literal('handle_dialog'),
    page: z.number(),
    accept: z.boolean(),
    promptText: z.string().optional(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.handleDialog(args.page, args.accept, args.promptText)
    response.text(args.accept ? 'Dialog accepted' : 'Dialog dismissed')
    response.data({
      action: 'handle_dialog',
      page: args.page,
      accept: args.accept,
      promptText: args.promptText,
    })
  },
})

export const focus = defineTool({
  name: 'focus',
  description: 'Focus an element by its ID. Scrolls into view first.',
  input: z.object({
    page: pageParam,
    element: elementParam,
  }),
  output: z.object({
    action: z.literal('focus'),
    page: z.number(),
    element: z.number(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.focus(args.page, args.element)
    response.text(`Focused [${args.element}]`)
    response.data({ action: 'focus', page: args.page, element: args.element })
  },
})

export const check = defineTool({
  name: 'check',
  description: 'Check a checkbox or radio button. No-op if already checked.',
  input: z.object({
    page: pageParam,
    element: elementParam,
  }),
  output: z.object({
    action: z.literal('check'),
    page: z.number(),
    element: z.number(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.check(args.page, args.element)
    response.text(`Checked [${args.element}]`)
    response.data({ action: 'check', page: args.page, element: args.element })
    response.includeSnapshot(args.page)
  },
})

export const check_and_verify = defineTool({
  name: 'check_and_verify',
  description:
    'Check a checkbox or radio control, then verify the expected checked state.',
  input: z.object({
    page: pageParam,
    element: elementParam,
    expect: actionExpectSchema
      .optional()
      .describe('Optional postcondition. Defaults to checkedEquals(true).'),
    retries: retriesParam,
    fallbackPolicy: z
      .enum(['none', 'dom_setter'])
      .default('dom_setter')
      .describe('Fallback if clicking did not update the control state'),
  }),
  output: z.object({
    action: z.literal('check_and_verify'),
    page: z.number(),
    element: z.number(),
    mode: z.enum(['click', 'dom_setter']),
    ...verifiedStateSchema,
  }),
  handler: async (args, ctx, response) => {
    const retries = args.retries ?? 0
    const fallbackPolicy = args.fallbackPolicy ?? 'dom_setter'
    const expect = withDefaultExpectElement(
      args.expect ?? {
        kind: 'checkedEquals',
        checked: true,
      },
      args.element,
    )
    const baseline = await ctx.browser.getPageState(args.page)
    let attempts = 0
    let mode: 'click' | 'dom_setter' = 'click'
    let waitResult = emptyWaitResult(
      describeActionExpect(expect),
      baseline.url,
      baseline.title,
    )

    for (let attempt = 0; attempt <= retries; attempt++) {
      attempts = attempt + 1
      await ctx.browser.check(args.page, args.element)
      waitResult = await ctx.browser.waitFor(args.page, expect, {
        baselineUrl: baseline.url,
        baselineTitle: baseline.title,
      })
      if (waitResult.matched) {
        response.text(
          `Checked [${args.element}] and verified ${waitResult.matchedBy ?? waitResult.target}.`,
        )
        response.data({
          action: 'check_and_verify',
          page: args.page,
          element: args.element,
          mode,
          ...verificationData(true, attempts, waitResult),
        })
        response.includeSnapshot(args.page)
        return
      }

      if (fallbackPolicy === 'dom_setter') {
        attempts += 1
        mode = 'dom_setter'
        await ctx.browser.setCheckedState(args.page, args.element, true)
        waitResult = await ctx.browser.waitFor(args.page, expect, {
          baselineUrl: baseline.url,
          baselineTitle: baseline.title,
        })
        if (waitResult.matched) {
          response.text(
            `Checked [${args.element}] and verified ${waitResult.matchedBy ?? waitResult.target} via DOM setter fallback.`,
          )
          response.data({
            action: 'check_and_verify',
            page: args.page,
            element: args.element,
            mode,
            ...verificationData(true, attempts, waitResult),
          })
          response.includeSnapshot(args.page)
          return
        }
      }

      if (attempt < retries) {
        mode = 'click'
        await pause(250)
      }
    }

    response.data({
      action: 'check_and_verify',
      page: args.page,
      element: args.element,
      mode,
      ...verificationData(false, attempts, waitResult),
    })
    response.error(
      `Checked [${args.element}] but did not verify ${waitResult.target} after ${attempts} attempt(s).`,
    )
    response.includeSnapshot(args.page)
  },
})

export const uncheck = defineTool({
  name: 'uncheck',
  description: 'Uncheck a checkbox. No-op if already unchecked.',
  input: z.object({
    page: pageParam,
    element: elementParam,
  }),
  output: z.object({
    action: z.literal('uncheck'),
    page: z.number(),
    element: z.number(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.uncheck(args.page, args.element)
    response.text(`Unchecked [${args.element}]`)
    response.data({ action: 'uncheck', page: args.page, element: args.element })
    response.includeSnapshot(args.page)
  },
})

export const upload_file = defineTool({
  name: 'upload_file',
  description:
    'Set file(s) on a file input element. Files must be absolute paths on disk.',
  input: z.object({
    page: pageParam,
    element: elementParam.describe(
      'Element ID of the <input type="file"> element',
    ),
    files: z.array(z.string()).describe('Absolute file paths to upload'),
  }),
  output: z.object({
    action: z.literal('upload_file'),
    page: z.number(),
    element: z.number(),
    files: z.array(z.string()),
    fileCount: z.number(),
  }),
  handler: async (args, ctx, response) => {
    await ctx.browser.uploadFile(args.page, args.element, args.files)
    response.text(`Set ${args.files.length} file(s) on [${args.element}]`)
    response.data({
      action: 'upload_file',
      page: args.page,
      element: args.element,
      files: args.files,
      fileCount: args.files.length,
    })
    response.includeSnapshot(args.page)
  },
})

export const select_option = defineTool({
  name: 'select_option',
  description:
    'Select an option in a <select> dropdown by value or visible text',
  input: z.object({
    page: pageParam,
    element: elementParam.describe('Element ID of the <select> element'),
    value: z.string().describe('Option value or visible text to select'),
  }),
  output: z.object({
    action: z.literal('select_option'),
    page: z.number(),
    element: z.number(),
    value: z.string(),
    selected: z.string(),
  }),
  handler: async (args, ctx, response) => {
    const selected = await ctx.browser.selectOption(
      args.page,
      args.element,
      args.value,
    )
    if (selected === null) {
      response.error(
        `Option "${args.value}" not found in select [${args.element}]. Use take_snapshot to see available options.`,
      )
      return
    }
    response.text(`Selected "${selected}" in [${args.element}]`)
    response.data({
      action: 'select_option',
      page: args.page,
      element: args.element,
      value: args.value,
      selected,
    })
    response.includeSnapshot(args.page)
  },
})
