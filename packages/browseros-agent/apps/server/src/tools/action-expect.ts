import { z } from 'zod'

const timeoutMsParam = z
  .number()
  .int()
  .min(1)
  .max(60_000)
  .optional()
  .describe('Maximum wait time in milliseconds')

export const actionExpectSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('selectorAppears'),
    selector: z.string().describe('CSS selector that must appear'),
    visible: z
      .boolean()
      .optional()
      .describe(
        'If true or omitted (default), element must also be visible (non-zero size, not display:none)',
      ),
    timeoutMs: timeoutMsParam,
  }),
  z.object({
    kind: z.literal('selectorDisappears'),
    selector: z.string().describe('CSS selector that must disappear'),
    timeoutMs: timeoutMsParam,
  }),
  z.object({
    kind: z.literal('textAppears'),
    text: z.string().describe('Visible page text that must appear'),
    exact: z
      .boolean()
      .optional()
      .describe(
        'If true, match as a whole word (word-boundary matching) to avoid partial matches',
      ),
    selector: z
      .string()
      .optional()
      .describe('Optional CSS selector to scope the text search within'),
    timeoutMs: timeoutMsParam,
  }),
  z.object({
    kind: z.literal('urlChanges'),
    fromUrl: z
      .string()
      .optional()
      .describe('Baseline URL. Defaults to the URL at verification start.'),
    timeoutMs: timeoutMsParam,
  }),
  z.object({
    kind: z.literal('valueEquals'),
    value: z.string().describe('Expected input value after the action'),
    element: z
      .number()
      .optional()
      .describe('Element ID to read back. Defaults to the acted-on element.'),
    timeoutMs: timeoutMsParam,
  }),
  z.object({
    kind: z.literal('checkedEquals'),
    checked: z.boolean().describe('Expected checked state after the action'),
    element: z
      .number()
      .optional()
      .describe('Element ID to read back. Defaults to the acted-on element.'),
    timeoutMs: timeoutMsParam,
  }),
  z.object({
    kind: z.literal('titleChanges'),
    fromTitle: z
      .string()
      .optional()
      .describe('Baseline title. Defaults to the title at verification start.'),
    timeoutMs: timeoutMsParam,
  }),
  z.object({
    kind: z.literal('domSettled'),
    timeoutMs: timeoutMsParam,
    stableForMs: z
      .number()
      .int()
      .min(50)
      .max(10_000)
      .optional()
      .describe('How long the DOM must remain unchanged before succeeding'),
  }),
  z.object({
    kind: z.literal('networkIdle'),
    timeoutMs: timeoutMsParam,
    idleForMs: z
      .number()
      .int()
      .min(100)
      .max(10_000)
      .optional()
      .describe(
        'How long the network must be idle (no in-flight requests) before succeeding. Defaults to 500ms.',
      ),
  }),
])

export type ActionExpect = z.infer<typeof actionExpectSchema>

export function describeActionExpect(expect: ActionExpect): string {
  switch (expect.kind) {
    case 'selectorAppears':
      return `selector "${expect.selector}" appears${expect.visible === false ? '' : ' (visible)'}`
    case 'selectorDisappears':
      return `selector "${expect.selector}" disappears`
    case 'textAppears': {
      const scope = expect.selector ? ` within "${expect.selector}"` : ''
      const mode = expect.exact ? ' (exact)' : ''
      return `text "${expect.text}" appears${scope}${mode}`
    }
    case 'urlChanges':
      return expect.fromUrl
        ? `URL changes from "${expect.fromUrl}"`
        : 'URL changes'
    case 'valueEquals':
      return `value becomes "${expect.value}"`
    case 'checkedEquals':
      return `checked state becomes ${expect.checked}`
    case 'titleChanges':
      return expect.fromTitle
        ? `title changes from "${expect.fromTitle}"`
        : 'title changes'
    case 'domSettled':
      return 'DOM settles'
    case 'networkIdle':
      return `network idle for ${expect.idleForMs ?? 500}ms`
  }
}

export function actionExpectTimeoutMs(
  expect: ActionExpect,
  fallbackMs = 10_000,
): number {
  return expect.timeoutMs ?? fallbackMs
}

export function withDefaultExpectElement(
  expect: ActionExpect,
  element: number,
): ActionExpect {
  switch (expect.kind) {
    case 'valueEquals':
      return expect.element === undefined ? { ...expect, element } : expect
    case 'checkedEquals':
      return expect.element === undefined ? { ...expect, element } : expect
    default:
      return expect
  }
}
