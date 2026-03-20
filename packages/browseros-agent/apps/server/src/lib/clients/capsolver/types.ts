export type CaptchaType =
  | 'ReCaptchaV2'
  | 'ReCaptchaV3'
  | 'HCaptcha'
  | 'FunCaptcha'
  | 'Turnstile'
  | 'GeeTestV3'
  | 'GeeTestV4'
  | 'ImageToText'
  | 'unknown'

export interface CaptchaDetectionResult {
  found: boolean
  type: CaptchaType
  siteKey?: string
  pageUrl: string
  /** Additional metadata needed by the solver */
  extra?: Record<string, unknown>
}

export interface CreateTaskRequest {
  clientKey: string
  task: Record<string, unknown>
}

export interface CreateTaskResponse {
  errorId: number
  errorCode?: string
  errorDescription?: string
  taskId?: string
}

export interface GetTaskResultRequest {
  clientKey: string
  taskId: string
}

export interface GetTaskResultResponse {
  errorId: number
  errorCode?: string
  errorDescription?: string
  status: 'idle' | 'processing' | 'ready' | 'failed'
  solution?: Record<string, unknown>
}

export interface CaptchaSolution {
  type: CaptchaType
  token?: string
  gRecaptchaResponse?: string
  /** Raw solution object for advanced usage */
  raw: Record<string, unknown>
}
