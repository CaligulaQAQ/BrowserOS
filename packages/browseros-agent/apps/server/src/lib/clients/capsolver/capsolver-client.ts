import { TIMEOUTS } from '@browseros/shared/constants/timeouts'
import { EXTERNAL_URLS } from '@browseros/shared/constants/urls'
import { logger } from '../../logger'
import type {
  CaptchaSolution,
  CaptchaType,
  CreateTaskRequest,
  CreateTaskResponse,
  GetTaskResultRequest,
  GetTaskResultResponse,
} from './types'

export class CapsolverClient {
  private baseUrl: string
  private clientKey: string

  constructor(clientKey: string, baseUrl?: string) {
    this.clientKey = clientKey
    this.baseUrl = baseUrl || EXTERNAL_URLS.CAPSOLVER_API
  }

  private async request<T>(path: string, body: unknown): Promise<T> {
    const controller = new AbortController()
    const timeoutId = setTimeout(
      () => controller.abort(),
      TIMEOUTS.CAPSOLVER_CREATE_TASK,
    )

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })

      if (!response.ok) {
        const errorText = await response.text()
        throw new Error(
          `Capsolver error: ${response.status} ${response.statusText} - ${errorText}`,
        )
      }

      return response.json()
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(
          `Capsolver request timed out after ${TIMEOUTS.CAPSOLVER_CREATE_TASK}ms`,
        )
      }
      throw error
    } finally {
      clearTimeout(timeoutId)
    }
  }

  private buildTaskPayload(
    type: CaptchaType,
    pageUrl: string,
    siteKey?: string,
    extra?: Record<string, unknown>,
  ): Record<string, unknown> {
    switch (type) {
      case 'ReCaptchaV2':
        return {
          type: 'ReCaptchaV2TaskProxyLess',
          websiteURL: pageUrl,
          websiteKey: siteKey,
          ...extra,
        }
      case 'ReCaptchaV3':
        return {
          type: 'ReCaptchaV3TaskProxyLess',
          websiteURL: pageUrl,
          websiteKey: siteKey,
          pageAction: extra?.pageAction ?? 'verify',
          ...extra,
        }
      case 'HCaptcha':
        return {
          type: 'HCaptchaTaskProxyLess',
          websiteURL: pageUrl,
          websiteKey: siteKey,
          ...extra,
        }
      case 'FunCaptcha':
        return {
          type: 'FunCaptchaTaskProxyLess',
          websiteURL: pageUrl,
          websitePublicKey: siteKey,
          ...extra,
        }
      case 'Turnstile':
        return {
          type: 'AntiTurnstileTaskProxyLess',
          websiteURL: pageUrl,
          websiteKey: siteKey,
          ...extra,
        }
      case 'GeeTestV3':
        return {
          type: 'GeeTestTaskProxyLess',
          websiteURL: pageUrl,
          gt: siteKey,
          challenge: (extra?.challenge as string) ?? '',
          ...extra,
        }
      case 'GeeTestV4':
        return {
          type: 'GeeTestTaskProxyLess',
          websiteURL: pageUrl,
          captchaId: siteKey,
          geetestApiServerSubdomain:
            (extra?.geetestApiServerSubdomain as string) ?? undefined,
          ...extra,
        }
      case 'ImageToText':
        return {
          type: 'ImageToTextTask',
          body: extra?.imageBase64 ?? '',
          ...extra,
        }
      default:
        throw new Error(`Unsupported captcha type: ${type}`)
    }
  }

  async createTask(
    type: CaptchaType,
    pageUrl: string,
    siteKey?: string,
    extra?: Record<string, unknown>,
  ): Promise<string> {
    const task = this.buildTaskPayload(type, pageUrl, siteKey, extra)

    const req: CreateTaskRequest = {
      clientKey: this.clientKey,
      task,
    }

    logger.debug('Creating capsolver task', { type, pageUrl })

    const res = await this.request<CreateTaskResponse>('/createTask', req)

    if (res.errorId !== 0 || !res.taskId) {
      throw new Error(
        `Capsolver createTask failed: ${res.errorCode} - ${res.errorDescription}`,
      )
    }

    return res.taskId
  }

  async pollResult(taskId: string): Promise<CaptchaSolution> {
    const startedAt = Date.now()
    const deadline = startedAt + TIMEOUTS.CAPSOLVER_POLL_RESULT

    while (Date.now() < deadline) {
      const req: GetTaskResultRequest = {
        clientKey: this.clientKey,
        taskId,
      }

      const res = await this.request<GetTaskResultResponse>(
        '/getTaskResult',
        req,
      )

      if (res.errorId !== 0) {
        throw new Error(
          `Capsolver getTaskResult failed: ${res.errorCode} - ${res.errorDescription}`,
        )
      }

      if (res.status === 'ready' && res.solution) {
        logger.debug('Capsolver task solved', {
          taskId,
          elapsedMs: Date.now() - startedAt,
        })
        return this.parseSolution(res.solution)
      }

      if (res.status === 'failed') {
        throw new Error(
          `Capsolver task failed: ${res.errorCode ?? 'unknown'} - ${res.errorDescription ?? ''}`,
        )
      }

      await new Promise((r) => setTimeout(r, TIMEOUTS.CAPSOLVER_POLL_INTERVAL))
    }

    throw new Error(
      `Capsolver task ${taskId} timed out after ${TIMEOUTS.CAPSOLVER_POLL_RESULT}ms`,
    )
  }

  private parseSolution(solution: Record<string, unknown>): CaptchaSolution {
    let token: string | undefined

    // GeeTest returns structured data rather than a single token
    if (solution.captcha_output || solution.geetest_validate) {
      token = JSON.stringify(solution)
    } else {
      token =
        (solution.gRecaptchaResponse as string) ??
        (solution.token as string) ??
        undefined
    }

    let type: CaptchaType = 'unknown'
    if (solution.gRecaptchaResponse) type = 'ReCaptchaV2'
    if (solution.token && !solution.captcha_output) type = 'Turnstile'
    if (solution.captcha_output) type = 'GeeTestV4'
    if (solution.geetest_validate) type = 'GeeTestV3'

    return {
      type,
      token,
      gRecaptchaResponse: solution.gRecaptchaResponse as string | undefined,
      raw: solution,
    }
  }

  async solve(
    type: CaptchaType,
    pageUrl: string,
    siteKey?: string,
    extra?: Record<string, unknown>,
  ): Promise<CaptchaSolution> {
    const taskId = await this.createTask(type, pageUrl, siteKey, extra)
    return this.pollResult(taskId)
  }
}
