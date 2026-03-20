import { z } from 'zod'
import type { Browser } from '../browser/browser'
import { CapsolverClient } from '../lib/clients/capsolver/capsolver-client'
import type { CaptchaType } from '../lib/clients/capsolver/types'
import { defineTool } from './framework'

const pageParam = z.number().describe('Page ID (from list_pages)')

const captchaTypeEnum = z.enum([
  'ReCaptchaV2',
  'ReCaptchaV3',
  'HCaptcha',
  'FunCaptcha',
  'Turnstile',
  'GeeTestV3',
  'GeeTestV4',
  'ImageToText',
])

function hasCapsolverKey(): boolean {
  return !!process.env.CAPSOLVER_API_KEY
}

async function solveGeeTestWithRetries(
  browser: Browser,
  page: number,
  maxRetries: number,
): Promise<{ solved: boolean; error?: string; elapsedMs: number }> {
  let lastResult:
    | Awaited<ReturnType<typeof browser.solveGeeTestSlider>>
    | undefined
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    lastResult = await browser.solveGeeTestSlider(page)
    if (lastResult.solved) return lastResult
    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 500))
    }
  }
  return (
    lastResult ?? { solved: false, elapsedMs: 0, error: 'No attempts made' }
  )
}

function getCapsolverClient(): CapsolverClient {
  const key = process.env.CAPSOLVER_API_KEY
  if (!key) {
    throw new Error(
      'CAPSOLVER_API_KEY environment variable is not set. ' +
        'Get your API key from https://dashboard.capsolver.com and set it in your environment.',
    )
  }
  return new CapsolverClient(key)
}

export const detect_captcha = defineTool({
  name: 'detect_captcha',
  description:
    'Detect if the current page contains a CAPTCHA (reCAPTCHA v2/v3, hCaptcha, Turnstile, FunCaptcha, GeeTest v3/v4). ' +
    'Returns the captcha type and siteKey if found.',
  input: z.object({
    page: pageParam,
  }),
  output: z.object({
    found: z.boolean(),
    type: z.string(),
    siteKey: z.string().optional(),
    pageUrl: z.string(),
  }),
  handler: async (args, ctx, response) => {
    const result = await ctx.browser.detectCaptcha(args.page)

    if (!result.found) {
      response.text('No CAPTCHA detected on this page.')
    } else {
      response.text(
        `Detected ${result.type} CAPTCHA${result.siteKey ? ` (siteKey: ${result.siteKey})` : ''}.`,
      )
    }

    response.data({
      found: result.found,
      type: result.type,
      siteKey: result.siteKey,
      pageUrl: result.pageUrl,
    })
  },
})

export const solve_captcha = defineTool({
  name: 'solve_captcha',
  description:
    'Solve a CAPTCHA on the current page. ' +
    'For GeeTest slider captchas, uses local AI-based solving (no API key needed). ' +
    'For other types (reCAPTCHA, hCaptcha, Turnstile, FunCaptcha), uses Capsolver (requires CAPSOLVER_API_KEY). ' +
    'First detects the captcha type automatically (or uses the provided type), ' +
    'then solves it and injects the token back into the page.',
  input: z.object({
    page: pageParam,
    type: captchaTypeEnum
      .optional()
      .describe(
        'Force a specific captcha type. If omitted, auto-detects from the page.',
      ),
    siteKey: z
      .string()
      .optional()
      .describe(
        'Override the siteKey. If omitted, auto-detects from the page.',
      ),
    autoSubmit: z
      .boolean()
      .default(false)
      .describe('If true, attempt to click the submit button after solving.'),
    maxRetries: z
      .number()
      .default(3)
      .describe('Max retries for local GeeTest slider solving.'),
  }),
  output: z.object({
    solved: z.boolean(),
    type: z.string(),
    token: z.string().optional(),
    injected: z.boolean(),
    elapsedMs: z.number(),
  }),
  handler: async (args, ctx, response) => {
    const startedAt = Date.now()

    // Step 1: Detect or use provided captcha info
    let captchaType: CaptchaType
    let siteKey: string | undefined
    let extra: Record<string, unknown> | undefined

    if (args.type) {
      captchaType = args.type
      siteKey = args.siteKey
    } else {
      const detection = await ctx.browser.detectCaptcha(args.page)
      if (!detection.found) {
        response.text('No CAPTCHA detected on this page.')
        response.data({
          solved: false,
          type: 'unknown',
          injected: false,
          elapsedMs: Date.now() - startedAt,
        })
        return
      }
      captchaType = detection.type
      siteKey = args.siteKey ?? detection.siteKey
      extra = detection.extra
    }

    // GeeTest slider: use local solver (no API key needed)
    if (captchaType === 'GeeTestV3' || captchaType === 'GeeTestV4') {
      response.text(`Solving ${captchaType} slider captcha locally...`)
      const result = await solveGeeTestWithRetries(
        ctx.browser,
        args.page,
        args.maxRetries,
      )
      const elapsedMs = Date.now() - startedAt

      response.text(
        result.solved
          ? `Solved ${captchaType} slider locally in ${(elapsedMs / 1000).toFixed(1)}s.`
          : `Local solver failed after ${args.maxRetries} attempts. ${result.error ?? ''}`,
      )
      response.data({
        solved: result.solved,
        type: captchaType,
        injected: result.solved,
        elapsedMs,
      })
      response.includeSnapshot(args.page)
      return
    }

    // Other captcha types: use Capsolver API
    if (!hasCapsolverKey()) {
      response.error(
        'CAPSOLVER_API_KEY environment variable is not set. ' +
          'Get your API key from https://dashboard.capsolver.com and set it in your environment.',
      )
      return
    }

    const client = getCapsolverClient()

    if (!siteKey && captchaType !== 'ImageToText') {
      response.error(
        `Could not determine siteKey for ${captchaType}. Please provide it manually via the siteKey parameter.`,
      )
      return
    }

    // Get page URL for the solver
    const pageState = await ctx.browser.getPageState(args.page)

    response.text(`Solving ${captchaType} CAPTCHA via Capsolver...`)

    let solution: Awaited<ReturnType<typeof client.solve>> | undefined
    try {
      solution = await client.solve(captchaType, pageState.url, siteKey, extra)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      response.error(`CAPTCHA solving failed: ${msg}`)
      response.data({
        solved: false,
        type: captchaType,
        injected: false,
        elapsedMs: Date.now() - startedAt,
      })
      return
    }

    const token = solution.token ?? solution.gRecaptchaResponse
    if (!token) {
      response.error(
        'Solver returned a solution but no token was found. Raw solution: ' +
          JSON.stringify(solution.raw),
      )
      response.data({
        solved: true,
        type: captchaType,
        injected: false,
        elapsedMs: Date.now() - startedAt,
      })
      return
    }

    // Inject token back into the page
    const injected = await ctx.browser.injectCaptchaToken(
      args.page,
      captchaType,
      token,
    )

    const elapsedMs = Date.now() - startedAt
    response.text(
      `Solved ${captchaType} CAPTCHA in ${(elapsedMs / 1000).toFixed(1)}s. ` +
        `Token ${injected ? 'injected successfully' : 'injection may have failed — check page state'}.`,
    )

    response.data({
      solved: true,
      type: captchaType,
      token,
      injected,
      elapsedMs,
    })

    response.includeSnapshot(args.page)
  },
})

export const solve_geetest_slider = defineTool({
  name: 'solve_geetest_slider',
  description:
    'Solve a GeeTest slider/puzzle captcha locally using computer vision. ' +
    'No API key required. Uses edge detection and template matching to find the puzzle offset, ' +
    'then simulates human-like mouse drag. Works with GeeTest v3 and v4 slider challenges.',
  input: z.object({
    page: pageParam,
    maxRetries: z
      .number()
      .default(3)
      .describe('Maximum number of solving attempts.'),
  }),
  output: z.object({
    solved: z.boolean(),
    offset: z.number().optional(),
    elapsedMs: z.number(),
    error: z.string().optional(),
  }),
  handler: async (args, ctx, response) => {
    response.text('Solving GeeTest slider captcha locally...')
    const result = await solveGeeTestWithRetries(
      ctx.browser,
      args.page,
      args.maxRetries,
    )

    response.text(
      result.solved
        ? `GeeTest slider solved in ${(result.elapsedMs / 1000).toFixed(1)}s.`
        : `Could not solve after ${args.maxRetries} attempts. ${result.error ?? ''}`,
    )
    response.data({
      solved: result.solved,
      offset: (result as { offset?: number }).offset,
      elapsedMs: result.elapsedMs,
      error: result.error,
    })
    response.includeSnapshot(args.page)
  },
})
