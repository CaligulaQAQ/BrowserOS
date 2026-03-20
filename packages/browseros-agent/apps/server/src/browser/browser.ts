import type { ProtocolApi } from '@browseros/cdp-protocol/protocol-api'
import { logger } from '../lib/logger'
import {
  type ActionExpect,
  actionExpectTimeoutMs,
  describeActionExpect,
} from '../tools/action-expect'
import type { CdpBackend, ControllerBackend } from './backends/types'
import type { BookmarkNode } from './bookmarks'
import * as bookmarks from './bookmarks'
import * as captcha from './captcha'
import {
  ConsoleCollector,
  type GetConsoleLogsOptions,
  type GetConsoleLogsResult,
} from './console-collector'
import {
  buildContentMarkdownExpression,
  type ContentMarkdownOptions,
} from './content-markdown'
import { type DomSearchResult, parseNodeAttributes } from './dom'
import * as elements from './elements'
import * as geetestSolver from './geetest-solver'
import type { HistoryEntry } from './history'
import * as history from './history'
import * as keyboard from './keyboard'
import * as mouse from './mouse'
import type { AXNode } from './snapshot'
import * as snapshot from './snapshot'
import type { TabGroup } from './tab-groups'
import * as tabGroups from './tab-groups'

export interface PageInfo {
  pageId: number
  targetId: string
  tabId: number
  url: string
  title: string
  isActive: boolean
  isLoading: boolean
  loadProgress: number
  isPinned: boolean
  isHidden: boolean
  windowId?: number
  index?: number
  groupId?: string
}

export interface WindowInfo {
  windowId: number
  windowType:
    | 'normal'
    | 'popup'
    | 'app'
    | 'devtools'
    | 'app_popup'
    | 'picture_in_picture'
  bounds: {
    left?: number
    top?: number
    width?: number
    height?: number
    windowState?: 'normal' | 'minimized' | 'maximized' | 'fullscreen'
  }
  isActive: boolean
  isVisible: boolean
  tabCount: number
  activeTabId?: number
}

export interface PageState {
  url: string
  title: string
}

export interface WaitForResult {
  matched: boolean
  target: string
  matchedBy?: string
  elapsedMs: number
  finalUrl: string
  finalTitle: string
  observedValue?: string | boolean | null
}

interface TabInfo {
  tabId: number
  targetId: string
  url: string
  title: string
  isActive: boolean
  isLoading: boolean
  loadProgress: number
  isPinned: boolean
  isHidden: boolean
  windowId?: number
  index?: number
  groupId?: string
}

const EXCLUDED_URL_PREFIXES = [
  'chrome-extension://',
  // chrome://new-tab comes in this let's keep it
  // 'chrome://',
  'chrome-untrusted://',
  'chrome-search://',
  'devtools://',
]

export class Browser {
  private cdp: CdpBackend
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: kept for later removal
  private controller: ControllerBackend
  private consoleCollector: ConsoleCollector
  private pages = new Map<number, PageInfo>()
  private sessions = new Map<string, string>()
  private nextPageId = 1

  constructor(cdp: CdpBackend, controller: ControllerBackend) {
    this.cdp = cdp
    this.controller = controller
    this.consoleCollector = new ConsoleCollector(cdp)
    this.setupEventHandlers()
  }

  isCdpConnected(): boolean {
    return this.cdp.isConnected()
  }

  private setupEventHandlers(): void {
    this.cdp.Target.on('detachedFromTarget', (params) => {
      if (params.sessionId) {
        for (const [targetId, sid] of this.sessions) {
          if (sid === params.sessionId) {
            this.sessions.delete(targetId)
            break
          }
        }
      }
    })
  }

  // --- Session management ---

  private async resolveSession(page: number): Promise<ProtocolApi> {
    let info = this.pages.get(page)
    if (!info) {
      await this.listPages()
      info = this.pages.get(page)
    }
    if (!info)
      throw new Error(
        `Unknown page ${page}. Use list_pages to see available pages.`,
      )
    const sessionId = await this.attachToPage(info.targetId, page)
    return this.cdp.session(sessionId)
  }

  private async attachToPage(
    targetId: string,
    pageId: number,
  ): Promise<string> {
    const cached = this.sessions.get(targetId)
    if (cached) return cached

    const result = await this.cdp.Target.attachToTarget({
      targetId,
      flatten: true,
    })

    const sessionId = result.sessionId
    const session = this.cdp.session(sessionId)

    await Promise.all([
      session.Page.enable(),
      session.DOM.enable(),
      session.Runtime.enable(),
      session.Log.enable(),
      session.Accessibility.enable(),
    ])

    this.sessions.set(targetId, sessionId)
    this.consoleCollector.attach(pageId, sessionId)

    return sessionId
  }

  // --- Pages ---

  async listPages(): Promise<PageInfo[]> {
    const result = await this.cdp.Browser.getTabs({ includeHidden: true })
    const tabs = (result.tabs as TabInfo[]).filter(
      (t) => !EXCLUDED_URL_PREFIXES.some((prefix) => t.url.startsWith(prefix)),
    )

    const seenTargetIds = new Set<string>()

    for (const tab of tabs) {
      seenTargetIds.add(tab.targetId)

      let found = false
      for (const info of this.pages.values()) {
        if (info.targetId === tab.targetId) {
          info.url = tab.url
          info.title = tab.title
          info.tabId = tab.tabId
          info.isActive = tab.isActive
          info.isLoading = tab.isLoading
          info.loadProgress = tab.loadProgress
          info.isPinned = tab.isPinned
          info.isHidden = tab.isHidden
          info.windowId = tab.windowId
          info.index = tab.index
          info.groupId = tab.groupId
          found = true
          break
        }
      }

      if (!found) {
        const pageId = this.nextPageId++
        this.pages.set(pageId, {
          pageId,
          targetId: tab.targetId,
          tabId: tab.tabId,
          url: tab.url,
          title: tab.title,
          isActive: tab.isActive,
          isLoading: tab.isLoading,
          loadProgress: tab.loadProgress,
          isPinned: tab.isPinned,
          isHidden: tab.isHidden,
          windowId: tab.windowId,
          index: tab.index,
          groupId: tab.groupId,
        })
      }
    }

    for (const [pageId, info] of this.pages) {
      if (!seenTargetIds.has(info.targetId)) {
        this.consoleCollector.detach(pageId)
        this.pages.delete(pageId)
      }
    }

    return [...this.pages.values()].sort((a, b) => a.pageId - b.pageId)
  }

  getTabIdForPage(pageId: number): number | undefined {
    return this.pages.get(pageId)?.tabId
  }

  async resolveTabIds(tabIds: number[]): Promise<Map<number, number>> {
    await this.listPages()
    const tabToPage = new Map<number, number>()
    for (const info of this.pages.values()) {
      if (tabIds.includes(info.tabId)) {
        tabToPage.set(info.tabId, info.pageId)
      }
    }
    return tabToPage
  }

  async getActivePage(): Promise<PageInfo | null> {
    const result = await this.cdp.Browser.getActiveTab()

    if (!result.tab) return null

    await this.listPages()

    for (const info of this.pages.values()) {
      if (info.targetId === (result.tab as TabInfo).targetId) return info
    }

    return null
  }

  async newPage(
    url: string,
    opts?: { hidden?: boolean; background?: boolean; windowId?: number },
  ): Promise<number> {
    const createResult = await this.cdp.Browser.createTab({
      url,
      ...(opts?.hidden !== undefined && { hidden: opts.hidden }),
      ...(opts?.background !== undefined && { background: opts.background }),
      ...(opts?.windowId !== undefined && { windowId: opts.windowId }),
    })

    const tabId = (createResult.tab as TabInfo).tabId
    let tabInfo: TabInfo | undefined
    for (let i = 0; i < 10; i++) {
      try {
        const infoResult = await this.cdp.Browser.getTabInfo({ tabId })
        tabInfo = infoResult.tab as TabInfo
        break
      } catch {
        await new Promise((r) => setTimeout(r, 100))
      }
    }
    if (!tabInfo) throw new Error(`Tab ${tabId} not found after creation`)

    const pageId = this.nextPageId++
    this.pages.set(pageId, {
      pageId,
      targetId: tabInfo.targetId,
      tabId: tabInfo.tabId,
      url: tabInfo.url || url,
      title: tabInfo.title || '',
      isActive: tabInfo.isActive,
      isLoading: tabInfo.isLoading,
      loadProgress: tabInfo.loadProgress,
      isPinned: tabInfo.isPinned,
      isHidden: tabInfo.isHidden,
      windowId: tabInfo.windowId,
      index: tabInfo.index,
      groupId: tabInfo.groupId,
    })
    return pageId
  }

  async closePage(page: number): Promise<void> {
    const info = this.pages.get(page)
    if (!info)
      throw new Error(
        `Unknown page ${page}. Use list_pages to see available pages.`,
      )
    await this.cdp.Browser.closeTab({ tabId: info.tabId })
    this.consoleCollector.detach(page)
    this.pages.delete(page)
    this.sessions.delete(info.targetId)
  }

  // --- Navigation ---

  private async waitForLoad(
    session: ProtocolApi,
    timeout = 30000,
  ): Promise<void> {
    const deadline = Date.now() + timeout
    await new Promise((r) => setTimeout(r, 50))

    while (Date.now() < deadline) {
      try {
        const result = await session.Runtime.evaluate({
          expression: 'document.readyState',
          returnByValue: true,
        })
        if ((result.result?.value as string) === 'complete') return
      } catch {
        // Context torn down during navigation — expected
      }
      await new Promise((r) => setTimeout(r, 150))
    }
  }

  async goto(page: number, url: string): Promise<void> {
    const session = await this.resolveSession(page)
    await session.Page.navigate({ url })
    await this.waitForLoad(session)
  }

  async goBack(page: number): Promise<void> {
    const session = await this.resolveSession(page)
    await session.Runtime.evaluate({
      expression: 'history.back()',
      awaitPromise: true,
    })
    await this.waitForLoad(session)
  }

  async goForward(page: number): Promise<void> {
    const session = await this.resolveSession(page)
    await session.Runtime.evaluate({
      expression: 'history.forward()',
      awaitPromise: true,
    })
    await this.waitForLoad(session)
  }

  async reload(page: number): Promise<void> {
    const session = await this.resolveSession(page)
    await session.Page.reload()
    await this.waitForLoad(session)
  }

  async getPageState(page: number): Promise<PageState> {
    const session = await this.resolveSession(page)
    return await this.readPageState(session)
  }

  private async readPageState(session: ProtocolApi): Promise<PageState> {
    const [urlResult, titleResult] = await Promise.allSettled([
      session.Runtime.evaluate({
        expression: 'location.href',
        returnByValue: true,
      }),
      session.Runtime.evaluate({
        expression: 'document.title',
        returnByValue: true,
      }),
    ])

    return {
      url:
        urlResult.status === 'fulfilled' &&
        typeof urlResult.value.result?.value === 'string'
          ? urlResult.value.result.value
          : '',
      title:
        titleResult.status === 'fulfilled' &&
        typeof titleResult.value.result?.value === 'string'
          ? titleResult.value.result.value
          : '',
    }
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: switch over many expect kinds is inherently complex
  private async evaluateWaitCondition(
    session: ProtocolApi,
    expect: ActionExpect,
    baseline: PageState,
  ): Promise<{
    matched: boolean
    matchedBy?: string
    observedValue?: string | boolean | null
  }> {
    switch (expect.kind) {
      case 'selectorAppears': {
        const checkVisible = expect.visible !== false // default true when undefined
        const expression = checkVisible
          ? `(function() {
              var el = document.querySelector(${JSON.stringify(expect.selector)});
              if (!el) return false;
              var style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden') return false;
              var rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            })()`
          : `!!document.querySelector(${JSON.stringify(expect.selector)})`
        const result = await session.Runtime.evaluate({
          expression,
          returnByValue: true,
        })
        const visible = result.result?.value === true
        return {
          matched: visible,
          matchedBy: visible
            ? `selector "${expect.selector}" appeared`
            : undefined,
          observedValue: visible,
        }
      }
      case 'selectorDisappears': {
        const result = await session.Runtime.evaluate({
          expression: `!!document.querySelector(${JSON.stringify(expect.selector)})`,
          returnByValue: true,
        })
        const stillPresent = result.result?.value === true
        return {
          matched: !stillPresent,
          matchedBy: !stillPresent
            ? `selector "${expect.selector}" disappeared`
            : undefined,
          observedValue: stillPresent,
        }
      }
      case 'textAppears': {
        const scope = expect.selector
          ? `document.querySelector(${JSON.stringify(expect.selector)})`
          : `document.body`
        const matchExpr =
          expect.exact === true
            ? `(function() {
              var el = ${scope};
              if (!el) return false;
              var text = el.innerText || '';
              var target = ${JSON.stringify(expect.text)};
              var escaped = target.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
              var re = new RegExp('(?:^|\\\\b|\\\\s)' + escaped + '(?:\\\\b|\\\\s|$)');
              return re.test(text);
            })()`
            : `(${scope}?.innerText?.includes(${JSON.stringify(expect.text)})) ?? false`
        const result = await session.Runtime.evaluate({
          expression: matchExpr,
          returnByValue: true,
        })
        const found = result.result?.value === true
        return {
          matched: found,
          matchedBy: found ? `text "${expect.text}" appeared` : undefined,
          observedValue: found,
        }
      }
      case 'urlChanges': {
        const current = await this.readPageState(session)
        const baselineUrl = expect.fromUrl ?? baseline.url
        const changed = current.url !== '' && current.url !== baselineUrl
        return {
          matched: changed,
          matchedBy: changed ? `URL changed to ${current.url}` : undefined,
          observedValue: current.url,
        }
      }
      case 'valueEquals': {
        if (expect.element === undefined) {
          throw new Error('valueEquals expects an element ID')
        }
        let value: string | null = null
        try {
          value = await elements.getInputValue(session, expect.element)
        } catch {
          value = null
        }
        return {
          matched: value === expect.value,
          matchedBy:
            value === expect.value
              ? `value equals "${expect.value}"`
              : undefined,
          observedValue: value,
        }
      }
      case 'checkedEquals': {
        if (expect.element === undefined) {
          throw new Error('checkedEquals expects an element ID')
        }
        let checked: boolean | null = null
        try {
          checked = Boolean(
            await elements.callOnElement(
              session,
              expect.element,
              'function(){return !!this.checked}',
            ),
          )
        } catch {
          checked = null
        }
        return {
          matched: checked === expect.checked,
          matchedBy:
            checked === expect.checked
              ? `checked state equals ${expect.checked}`
              : undefined,
          observedValue: checked,
        }
      }
      case 'titleChanges': {
        const current = await this.readPageState(session)
        const baselineTitle = expect.fromTitle ?? baseline.title
        const changed = current.title !== '' && current.title !== baselineTitle
        return {
          matched: changed,
          matchedBy: changed
            ? `title changed to "${current.title}"`
            : undefined,
          observedValue: current.title,
        }
      }
      case 'domSettled': {
        return {
          matched: await this.waitForDomSettled(
            session,
            actionExpectTimeoutMs(expect),
            expect.stableForMs ?? 500,
          ),
          matchedBy: 'DOM settled',
        }
      }
      case 'networkIdle': {
        return {
          matched: await this.waitForNetworkIdle(
            session,
            actionExpectTimeoutMs(expect),
            expect.idleForMs ?? 500,
          ),
          matchedBy: 'network idle',
        }
      }
    }
  }

  private async waitForNetworkIdle(
    session: ProtocolApi,
    timeoutMs: number,
    idleForMs: number,
  ): Promise<boolean> {
    const result = await session.Runtime.evaluate({
      expression: `(async () => {
        return await new Promise((resolve) => {
          var inflight = 0;
          var finished = false;
          var idleTimer = 0;
          var timeoutTimer = 0;
          var origFetch = window.fetch;
          var origXhrOpen = XMLHttpRequest.prototype.open;
          var origXhrSend = XMLHttpRequest.prototype.send;
          function cleanup(value) {
            if (finished) return;
            finished = true;
            clearTimeout(idleTimer);
            clearTimeout(timeoutTimer);
            window.fetch = origFetch;
            XMLHttpRequest.prototype.open = origXhrOpen;
            XMLHttpRequest.prototype.send = origXhrSend;
            resolve(value);
          }
          function onRequestEnd() {
            inflight = Math.max(0, inflight - 1);
            if (inflight === 0) armIdleTimer();
          }
          function armIdleTimer() {
            clearTimeout(idleTimer);
            idleTimer = window.setTimeout(function() { cleanup(true); }, ${idleForMs});
          }
          // Intercept fetch
          window.fetch = function() {
            inflight++;
            clearTimeout(idleTimer);
            return origFetch.apply(this, arguments).finally(onRequestEnd);
          };
          // Intercept XHR
          XMLHttpRequest.prototype.send = function() {
            inflight++;
            clearTimeout(idleTimer);
            this.addEventListener('loadend', onRequestEnd);
            return origXhrSend.apply(this, arguments);
          };
          timeoutTimer = window.setTimeout(function() { cleanup(false); }, ${timeoutMs});
          if (inflight === 0) armIdleTimer();
        });
      })()`,
      returnByValue: true,
      awaitPromise: true,
    })
    return result.result?.value === true
  }

  private async waitForDomSettled(
    session: ProtocolApi,
    timeoutMs: number,
    stableForMs: number,
  ): Promise<boolean> {
    const result = await session.Runtime.evaluate({
      expression: `(async () => {
        const target = document.body || document.documentElement;
        if (!target) return false;
        return await new Promise((resolve) => {
          let finished = false;
          let stableTimer = 0;
          let timeoutTimer = 0;
          const cleanup = (value) => {
            if (finished) return;
            finished = true;
            observer.disconnect();
            clearTimeout(stableTimer);
            clearTimeout(timeoutTimer);
            resolve(value);
          };
          const armStableTimer = () => {
            clearTimeout(stableTimer);
            stableTimer = window.setTimeout(() => cleanup(true), ${stableForMs});
          };
          const observer = new MutationObserver(() => {
            armStableTimer();
          });
          observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
          timeoutTimer = window.setTimeout(() => cleanup(false), ${timeoutMs});
          armStableTimer();
        });
      })()`,
      returnByValue: true,
      awaitPromise: true,
    })
    return result.result?.value === true
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: handles many expect kinds with baseline resolution
  async waitFor(
    page: number,
    expect: ActionExpect,
    opts?: { baselineUrl?: string; baselineTitle?: string },
  ): Promise<WaitForResult> {
    const session = await this.resolveSession(page)
    const target = describeActionExpect(expect)
    const timeoutMs = actionExpectTimeoutMs(expect)
    const startedAt = Date.now()
    const baseline: PageState = {
      url: opts?.baselineUrl ?? '',
      title: opts?.baselineTitle ?? '',
    }

    if (expect.kind === 'urlChanges' && baseline.url === '') {
      baseline.url = expect.fromUrl ?? ''
    }
    if (expect.kind === 'titleChanges' && baseline.title === '') {
      baseline.title = expect.fromTitle ?? ''
    }

    if (
      (expect.kind === 'urlChanges' && baseline.url === '') ||
      (expect.kind === 'titleChanges' && baseline.title === '')
    ) {
      const current = await this.readPageState(session)
      if (expect.kind === 'urlChanges' && baseline.url === '') {
        baseline.url = current.url
      }
      if (expect.kind === 'titleChanges' && baseline.title === '') {
        baseline.title = current.title
      }
    }

    // domSettled and networkIdle are event-driven, handle them separately
    if (expect.kind === 'domSettled') {
      const matched = await this.waitForDomSettled(
        session,
        timeoutMs,
        expect.stableForMs ?? 500,
      )
      const finalState = await this.readPageState(session)
      return {
        matched,
        target,
        matchedBy: matched ? 'DOM settled' : undefined,
        elapsedMs: Date.now() - startedAt,
        finalUrl: finalState.url,
        finalTitle: finalState.title,
      }
    }

    if (expect.kind === 'networkIdle') {
      const matched = await this.waitForNetworkIdle(
        session,
        timeoutMs,
        expect.idleForMs ?? 500,
      )
      const finalState = await this.readPageState(session)
      return {
        matched,
        target,
        matchedBy: matched ? 'network idle' : undefined,
        elapsedMs: Date.now() - startedAt,
        finalUrl: finalState.url,
        finalTitle: finalState.title,
      }
    }

    const deadline = startedAt + timeoutMs
    let observedValue: string | boolean | null | undefined
    // Exponential backoff: start fast (50ms) to catch quick changes, ramp up to 200ms
    let pollInterval = 50

    while (Date.now() < deadline) {
      try {
        const evaluation = await this.evaluateWaitCondition(
          session,
          expect,
          baseline,
        )
        observedValue = evaluation.observedValue
        if (evaluation.matched) {
          const finalState = await this.readPageState(session)
          return {
            matched: true,
            target,
            matchedBy: evaluation.matchedBy,
            elapsedMs: Date.now() - startedAt,
            finalUrl: finalState.url,
            finalTitle: finalState.title,
            observedValue,
          }
        }
      } catch {
        // The page can briefly tear down execution contexts during navigation.
      }

      await new Promise((resolve) => setTimeout(resolve, pollInterval))
      pollInterval = Math.min(pollInterval * 1.5, 200)
    }

    const finalState = await this.readPageState(session)
    return {
      matched: false,
      target,
      elapsedMs: Date.now() - startedAt,
      finalUrl: finalState.url,
      finalTitle: finalState.title,
      observedValue,
    }
  }

  // --- Observation ---

  private async fetchAXTree(session: ProtocolApi): Promise<AXNode[]> {
    const result = await session.Accessibility.getFullAXTree()
    return (result.nodes as AXNode[]) ?? []
  }

  async snapshot(page: number): Promise<string> {
    const session = await this.resolveSession(page)
    const nodes = await this.fetchAXTree(session)
    if (nodes.length === 0) return ''

    const lines = snapshot.buildInteractiveTree(nodes)

    // Filter out invisible elements by checking visibility via CDP
    const filteredLines: string[] = []
    for (const line of lines) {
      const match = line.match(/^\[(\d+)\]/)
      if (match) {
        const nodeId = Number(match[1])
        const visible = await snapshot.checkElementVisibility(session, nodeId)
        if (visible) filteredLines.push(line)
      } else {
        filteredLines.push(line)
      }
    }

    try {
      const cursorElements =
        await snapshot.findCursorInteractiveElements(session)

      if (cursorElements.length > 0) {
        const includedIds = new Set<number>()
        for (const line of filteredLines) {
          const match = line.match(/^\[(\d+)\]/)
          if (match) includedIds.add(Number(match[1]))
        }

        for (const el of cursorElements) {
          if (includedIds.has(el.backendNodeId)) continue
          filteredLines.push(`[${el.backendNodeId}] clickable "${el.text}"`)
        }
      }
    } catch {
      // cursor detection is best-effort; AX tree results are still returned
    }

    return filteredLines.join('\n')
  }

  async getPageLinks(
    page: number,
  ): Promise<Array<{ text: string; href: string }>> {
    const session = await this.resolveSession(page)
    const nodes = await this.fetchAXTree(session)
    const linkNodes = snapshot.extractLinkNodes(nodes)
    if (linkNodes.length === 0) return []

    const results: Array<{ text: string; href: string }> = []
    const seen = new Set<string>()

    for (const link of linkNodes) {
      try {
        const resolved = await session.DOM.resolveNode({
          backendNodeId: link.backendDOMNodeId,
        })
        if (!resolved.object?.objectId) continue

        const hrefResult = await session.Runtime.callFunctionOn({
          objectId: resolved.object.objectId,
          functionDeclaration:
            'function() { return this.href || this.getAttribute("href") || ""; }',
          returnByValue: true,
        })

        const href = hrefResult.result?.value as string
        if (!href || href.startsWith('javascript:') || seen.has(href)) continue
        seen.add(href)
        results.push({ text: link.text, href })
      } catch {
        // skip unresolvable nodes
      }
    }

    return results
  }

  async enhancedSnapshot(page: number): Promise<string> {
    const session = await this.resolveSession(page)
    const nodes = await this.fetchAXTree(session)
    if (nodes.length === 0) return ''

    const treeLines = snapshot.buildEnhancedTree(nodes)

    try {
      const cursorElements =
        await snapshot.findCursorInteractiveElements(session)

      if (cursorElements.length > 0) {
        const includedIds = new Set<number>()
        for (const line of treeLines) {
          const match = line.match(/\[(\d+)\]/)
          if (match) includedIds.add(Number(match[1]))
        }

        const extras: string[] = []
        for (const el of cursorElements) {
          if (includedIds.has(el.backendNodeId)) continue
          extras.push(
            `[${el.backendNodeId}] clickable "${el.text}" (${el.reasons.join(', ')})`,
          )
        }

        if (extras.length > 0) {
          treeLines.push('# Cursor-interactive (no ARIA role):')
          treeLines.push(...extras)
        }
      }
    } catch (err) {
      logger.debug('Cursor-interactive detection failed', {
        error: String(err),
      })
    }

    return treeLines.join('\n')
  }

  async content(page: number, selector?: string): Promise<string> {
    const session = await this.resolveSession(page)
    const expression = selector
      ? `(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '')`
      : `(document.body?.innerText ?? '')`

    const result = await session.Runtime.evaluate({
      expression,
      returnByValue: true,
    })

    return (result.result?.value as string) ?? ''
  }

  async contentAsMarkdown(
    page: number,
    opts?: Omit<ContentMarkdownOptions, 'selector'> & { selector?: string },
  ): Promise<string> {
    const session = await this.resolveSession(page)
    const expression = buildContentMarkdownExpression({
      selector: opts?.selector,
      viewportOnly: opts?.viewportOnly,
      includeLinks: opts?.includeLinks,
      includeImages: opts?.includeImages,
    })

    const result = await session.Runtime.evaluate({
      expression,
      returnByValue: true,
    })

    return (result.result?.value as string) ?? ''
  }

  async screenshot(
    page: number,
    opts: { format: string; quality?: number; fullPage: boolean },
  ): Promise<{ data: string; mimeType: string; devicePixelRatio: number }> {
    const session = await this.resolveSession(page)

    const params: Record<string, unknown> = {
      format: opts.format,
      captureBeyondViewport: opts.fullPage,
    }
    if (opts.quality !== undefined) params.quality = opts.quality

    const [screenshotResult, dprResult] = await Promise.allSettled([
      session.Page.captureScreenshot(
        params as Parameters<ProtocolApi['Page']['captureScreenshot']>[0],
      ),
      session.Runtime.evaluate({
        expression: 'window.devicePixelRatio',
        returnByValue: true,
      }),
    ])

    if (screenshotResult.status === 'rejected') throw screenshotResult.reason

    const result = screenshotResult.value
    const devicePixelRatio =
      dprResult.status === 'fulfilled' &&
      typeof dprResult.value.result?.value === 'number'
        ? dprResult.value.result.value
        : 1

    return {
      data: result.data,
      mimeType: `image/${opts.format}`,
      devicePixelRatio,
    }
  }

  async evaluate(
    page: number,
    expression: string,
  ): Promise<{
    value?: unknown
    error?: string
    description?: string
  }> {
    const session = await this.resolveSession(page)

    const result = await session.Runtime.evaluate({
      expression,
      returnByValue: true,
      awaitPromise: true,
    })

    if (result.exceptionDetails) {
      return {
        error:
          result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text,
      }
    }

    return {
      value: result.result?.value,
      description: result.result?.description,
    }
  }

  async getDom(page: number, opts?: { selector?: string }): Promise<string> {
    const session = await this.resolveSession(page)
    const doc = await session.DOM.getDocument({ depth: 0 })

    let nodeId = doc.root.nodeId
    if (opts?.selector) {
      const found = await session.DOM.querySelector({
        nodeId: doc.root.nodeId,
        selector: opts.selector,
      })
      if (!found.nodeId) return ''
      nodeId = found.nodeId
    }

    const result = await session.DOM.getOuterHTML({ nodeId })
    return result.outerHTML
  }

  async searchDom(
    page: number,
    query: string,
    opts?: { limit?: number },
  ): Promise<{ results: DomSearchResult[]; totalCount: number }> {
    const session = await this.resolveSession(page)
    const limit = opts?.limit ?? 25

    await session.DOM.getDocument({ depth: 0 })
    const search = await session.DOM.performSearch({ query })
    const count = Math.min(search.resultCount, limit)

    if (count === 0) {
      await session.DOM.discardSearchResults({ searchId: search.searchId })
      return { results: [], totalCount: search.resultCount }
    }

    try {
      const matched = await session.DOM.getSearchResults({
        searchId: search.searchId,
        fromIndex: 0,
        toIndex: count,
      })

      const results: DomSearchResult[] = []
      const seen = new Set<number>()
      for (const nodeId of matched.nodeIds) {
        try {
          const desc = await session.DOM.describeNode({ nodeId, depth: 0 })
          let node = desc.node
          let resolvedNodeId = nodeId

          // Text/comment nodes: resolve to parent element via JS
          if (node.nodeType !== 1) {
            const resolved = await session.DOM.resolveNode({ nodeId })
            if (!resolved.object.objectId) continue
            const parentResult = await session.Runtime.callFunctionOn({
              objectId: resolved.object.objectId,
              functionDeclaration: 'function() { return this.parentElement; }',
              returnByValue: false,
            })
            if (!parentResult.result.objectId) continue
            const parentNode = await session.DOM.requestNode({
              objectId: parentResult.result.objectId,
            })
            resolvedNodeId = parentNode.nodeId
            const parentDesc = await session.DOM.describeNode({
              nodeId: parentNode.nodeId,
              depth: 0,
            })
            node = parentDesc.node
          }

          if (node.nodeType !== 1) continue
          if (seen.has(node.backendNodeId)) continue
          seen.add(node.backendNodeId)

          results.push({
            tag: node.localName,
            nodeId: resolvedNodeId,
            backendNodeId: node.backendNodeId,
            attributes: parseNodeAttributes(node),
          })
        } catch {
          // node may have been removed between search and describe
        }
      }

      return { results, totalCount: search.resultCount }
    } finally {
      await session.DOM.discardSearchResults({ searchId: search.searchId })
    }
  }

  // --- Input ---

  async click(
    page: number,
    element: number,
    opts?: { button?: string; clickCount?: number },
  ): Promise<{ x: number; y: number } | undefined> {
    const session = await this.resolveSession(page)

    await elements.scrollIntoView(session, element)

    try {
      const center = await elements.getElementCenter(session, element)

      // Check if center is occluded; if so, try to find an unoccluded point
      const hitCheck = await elements.isElementAtPoint(
        session,
        element,
        center.x,
        center.y,
      )

      let { x, y } = center
      if (!hitCheck.hit) {
        logger.debug(
          `Element ${element} center occluded by <${hitCheck.tagName}>, searching for clickable point`,
        )
        const alt = await elements.findClickablePoint(session, element)
        if (alt) {
          x = alt.x
          y = alt.y
        } else {
          logger.debug(
            `No unoccluded point found for element=${element}, falling back to JS click`,
          )
          await elements.jsClick(session, element)
          return undefined
        }
      }

      await mouse.dispatchClick(
        session,
        x,
        y,
        opts?.button ?? 'left',
        opts?.clickCount ?? 1,
        0,
      )
      return { x, y }
    } catch {
      logger.debug(
        `CDP click failed for element=${element}, falling back to JS click`,
      )
      await elements.jsClick(session, element)
      return undefined
    }
  }

  async clickAt(
    page: number,
    x: number,
    y: number,
    opts?: { button?: string; clickCount?: number },
  ): Promise<void> {
    const session = await this.resolveSession(page)
    await mouse.dispatchClick(
      session,
      x,
      y,
      opts?.button ?? 'left',
      opts?.clickCount ?? 1,
      0,
    )
  }

  async hoverAt(page: number, x: number, y: number): Promise<void> {
    const session = await this.resolveSession(page)
    await mouse.dispatchHover(session, x, y)
  }

  async typeAt(
    page: number,
    x: number,
    y: number,
    text: string,
    clear = false,
  ): Promise<void> {
    const session = await this.resolveSession(page)
    await mouse.dispatchClick(session, x, y, 'left', 1, 0)
    if (clear) await keyboard.clearField(session)
    await keyboard.typeText(session, text)
  }

  async dragAt(
    page: number,
    from: { x: number; y: number },
    to: { x: number; y: number },
  ): Promise<void> {
    const session = await this.resolveSession(page)
    await mouse.dispatchDrag(session, from, to)
  }

  async hover(
    page: number,
    element: number,
  ): Promise<{ x: number; y: number }> {
    const session = await this.resolveSession(page)

    await elements.scrollIntoView(session, element)
    const { x, y } = await elements.getElementCenter(session, element)
    await mouse.dispatchHover(session, x, y)
    return { x, y }
  }

  async fill(
    page: number,
    element: number,
    text: string,
    clear = true,
  ): Promise<{ x: number; y: number } | undefined> {
    const session = await this.resolveSession(page)

    await elements.scrollIntoView(session, element)

    // Always click to guarantee real keyboard focus.
    // DOM.focus() is unreliable for shadow DOM, iframes, and custom components.
    let coords: { x: number; y: number } | undefined
    try {
      const center = await elements.getElementCenter(session, element)

      // Check occlusion and find a clickable point if center is blocked
      const hitCheck = await elements.isElementAtPoint(
        session,
        element,
        center.x,
        center.y,
      )
      let { x, y } = center
      if (!hitCheck.hit) {
        const alt = await elements.findClickablePoint(session, element)
        if (alt) {
          x = alt.x
          y = alt.y
        }
      }

      await mouse.dispatchClick(session, x, y, 'left', 1, 0)
      coords = { x, y }
    } catch {
      // Fallback to DOM.focus() if we can't get coordinates
      try {
        await elements.focusElement(session, element)
      } catch {
        logger.warn('Could not focus element via click or DOM.focus()')
      }
    }

    if (clear) {
      // Primary: keyboard select-all + backspace
      await keyboard.clearField(session)

      // Fallback: if field still has content, triple-click to select all
      // then typeText will overwrite the selection
      if (coords) {
        const value = await elements.getInputValue(session, element)
        if (value) {
          await mouse.dispatchClick(session, coords.x, coords.y, 'left', 3, 0)
        }
      }
    }

    await keyboard.typeText(session, text)
    return coords
  }

  async pressKey(page: number, key: string): Promise<void> {
    const session = await this.resolveSession(page)
    await keyboard.pressCombo(session, key)
  }

  async readElementValue(page: number, element: number): Promise<string> {
    const session = await this.resolveSession(page)
    return await elements.getInputValue(session, element)
  }

  async setElementValue(
    page: number,
    element: number,
    value: string,
  ): Promise<string> {
    const session = await this.resolveSession(page)
    const result = await elements.callOnElement(
      session,
      element,
      `function(nextValue){
        function findDescriptor(target, key) {
          var current = target;
          while (current) {
            var descriptor = Object.getOwnPropertyDescriptor(current, key);
            if (descriptor) return descriptor;
            current = Object.getPrototypeOf(current);
          }
          return null;
        }
        var descriptor = findDescriptor(this, 'value');
        if (descriptor && descriptor.set) {
          descriptor.set.call(this, nextValue);
        } else {
          this.value = nextValue;
        }
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return this.value ?? this.textContent ?? '';
      }`,
      [value],
    )
    return typeof result === 'string' ? result : ''
  }

  async isChecked(page: number, element: number): Promise<boolean> {
    const session = await this.resolveSession(page)
    return Boolean(
      await elements.callOnElement(
        session,
        element,
        'function(){return !!this.checked}',
      ),
    )
  }

  async setCheckedState(
    page: number,
    element: number,
    checked: boolean,
  ): Promise<boolean> {
    const session = await this.resolveSession(page)
    const result = await elements.callOnElement(
      session,
      element,
      `function(nextChecked){
        function findDescriptor(target, key) {
          var current = target;
          while (current) {
            var descriptor = Object.getOwnPropertyDescriptor(current, key);
            if (descriptor) return descriptor;
            current = Object.getPrototypeOf(current);
          }
          return null;
        }
        var descriptor = findDescriptor(this, 'checked');
        if (descriptor && descriptor.set) {
          descriptor.set.call(this, nextChecked);
        } else {
          this.checked = nextChecked;
        }
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return !!this.checked;
      }`,
      [checked],
    )
    return result === true
  }

  async drag(
    page: number,
    sourceElement: number,
    target: { element?: number; x?: number; y?: number },
  ): Promise<{
    from: { x: number; y: number }
    to: { x: number; y: number }
  }> {
    const session = await this.resolveSession(page)

    await elements.scrollIntoView(session, sourceElement)
    const from = await elements.getElementCenter(session, sourceElement)

    let to: { x: number; y: number }
    if (target.element !== undefined) {
      to = await elements.getElementCenter(session, target.element)
    } else if (target.x !== undefined && target.y !== undefined) {
      to = { x: target.x, y: target.y }
    } else {
      throw new Error(
        'Provide either target element or both targetX and targetY.',
      )
    }

    await mouse.dispatchDrag(session, from, to)
    return { from, to }
  }

  async scroll(
    page: number,
    direction: string,
    amount: number,
    element?: number,
  ): Promise<void> {
    const session = await this.resolveSession(page)

    if (
      (direction !== 'left' &&
        direction !== 'right' &&
        direction !== 'up' &&
        direction !== 'down') ||
      amount === 0
    )
      return

    let x: number
    let y: number
    if (element !== undefined) {
      const center = await elements.getElementCenter(session, element)
      x = center.x
      y = center.y
    } else {
      const metrics = await session.Page.getLayoutMetrics()
      x = metrics.layoutViewport.clientWidth / 2
      y = metrics.layoutViewport.clientHeight / 2
    }

    // Scroll step-by-step (1 tick = 120px) with a short pause between steps
    // so lazy-loaded content has time to render
    const stepPixels = 120
    const stepDeltaX =
      direction === 'left'
        ? -stepPixels
        : direction === 'right'
          ? stepPixels
          : 0
    const stepDeltaY =
      direction === 'up' ? -stepPixels : direction === 'down' ? stepPixels : 0

    const beforeWindowPosition =
      element === undefined
        ? await this.getWindowScrollPosition(session)
        : undefined

    for (let i = 0; i < amount; i++) {
      await mouse.dispatchScroll(session, x, y, stepDeltaX, stepDeltaY)
      // Pause between steps to let content load; skip pause on last step
      if (i < amount - 1) {
        await new Promise((r) => setTimeout(r, 100))
      }
    }

    // Wait for any triggered lazy-load rendering to settle
    await new Promise((r) => setTimeout(r, 150))

    if (beforeWindowPosition === undefined) return

    const totalDeltaX = stepDeltaX * amount
    const totalDeltaY = stepDeltaY * amount
    const afterWindowPosition = await this.getWindowScrollPosition(session)
    const moved = this.didScrollInExpectedDirection(
      beforeWindowPosition,
      afterWindowPosition,
      totalDeltaX,
      totalDeltaY,
    )
    if (moved) return

    await this.fallbackWindowScroll(session, totalDeltaX, totalDeltaY)
  }

  private async getWindowScrollPosition(
    session: ProtocolApi,
  ): Promise<{ x: number; y: number }> {
    const result = await session.Runtime.evaluate({
      expression:
        '({ x: window.scrollX ?? window.pageXOffset ?? 0, y: window.scrollY ?? window.pageYOffset ?? 0 })',
      returnByValue: true,
    })
    const value = (result.result?.value ?? {}) as { x?: number; y?: number }
    return {
      x: typeof value.x === 'number' ? value.x : 0,
      y: typeof value.y === 'number' ? value.y : 0,
    }
  }

  private didScrollInExpectedDirection(
    before: { x: number; y: number },
    after: { x: number; y: number },
    deltaX: number,
    deltaY: number,
  ): boolean {
    if (deltaX > 0 && after.x > before.x) return true
    if (deltaX < 0 && after.x < before.x) return true
    if (deltaY > 0 && after.y > before.y) return true
    if (deltaY < 0 && after.y < before.y) return true
    return false
  }

  private async fallbackWindowScroll(
    session: ProtocolApi,
    deltaX: number,
    deltaY: number,
  ): Promise<void> {
    await session.Runtime.evaluate({
      expression: `window.scrollBy(${deltaX}, ${deltaY})`,
      returnByValue: true,
    })
  }

  async handleDialog(
    page: number,
    accept: boolean,
    promptText?: string,
  ): Promise<void> {
    const session = await this.resolveSession(page)
    await session.Page.handleJavaScriptDialog({
      accept,
      ...(promptText !== undefined && { promptText }),
    })
  }

  async selectOption(
    page: number,
    element: number,
    value: string,
  ): Promise<string | null> {
    const session = await this.resolveSession(page)

    const selected = await elements.callOnElement(
      session,
      element,
      `function(val){
				for(var i=0;i<this.options.length;i++){
					if(this.options[i].value===val||this.options[i].textContent.trim()===val){
						this.selectedIndex=i;
						this.dispatchEvent(new Event('change',{bubbles:true}));
						return this.options[i].textContent.trim();
					}
				}
				return null;
			}`,
      [value],
    )

    return selected as string | null
  }

  // --- Form helpers ---

  async focus(page: number, element: number): Promise<void> {
    const session = await this.resolveSession(page)
    await elements.scrollIntoView(session, element)
    await elements.focusElement(session, element)
  }

  async check(page: number, element: number): Promise<boolean> {
    const session = await this.resolveSession(page)
    const checked = await elements.callOnElement(
      session,
      element,
      'function(){return this.checked}',
    )
    if (!checked) await this.click(page, element)
    return true
  }

  async uncheck(page: number, element: number): Promise<boolean> {
    const session = await this.resolveSession(page)
    const checked = await elements.callOnElement(
      session,
      element,
      'function(){return this.checked}',
    )
    if (checked) await this.click(page, element)
    return false
  }

  async uploadFile(
    page: number,
    element: number,
    files: string[],
  ): Promise<void> {
    const session = await this.resolveSession(page)
    await session.DOM.setFileInputFiles({ files, backendNodeId: element })
  }

  // --- Captcha ---

  async detectCaptcha(page: number): Promise<captcha.DetectResult> {
    const session = await this.resolveSession(page)
    const state = await this.readPageState(session)
    return captcha.detectCaptcha(session, state.url)
  }

  async injectCaptchaToken(
    page: number,
    type: captcha.CaptchaTypeParam,
    token: string,
  ): Promise<boolean> {
    const session = await this.resolveSession(page)
    return captcha.injectCaptchaToken(session, type, token)
  }

  async solveGeeTestSlider(
    page: number,
  ): Promise<geetestSolver.SliderSolveResult> {
    const session = await this.resolveSession(page)
    return geetestSolver.solveGeeTestSlider(session)
  }

  // --- File operations ---

  async printToPDF(
    page: number,
    opts?: { landscape?: boolean; printBackground?: boolean },
  ): Promise<{ data: string }> {
    const session = await this.resolveSession(page)
    const result = await session.Page.printToPDF({
      landscape: opts?.landscape ?? false,
      printBackground: opts?.printBackground ?? true,
    })
    return { data: result.data }
  }

  async downloadViaClick(
    page: number,
    element: number,
    downloadPath: string,
  ): Promise<{ filePath: string; suggestedFilename: string }> {
    await this.cdp.Browser.setDownloadBehavior({
      behavior: 'allowAndName',
      downloadPath,
      eventsEnabled: true,
    })

    return new Promise<{ filePath: string; suggestedFilename: string }>(
      (resolve, reject) => {
        let guid = ''
        let suggestedFilename = ''
        const timeout = setTimeout(() => {
          cleanUp()
          reject(new Error('Download timed out after 60s'))
        }, 60000)

        const unsubBegin = this.cdp.Browser.on(
          'downloadWillBegin',
          (params) => {
            guid = params.guid
            suggestedFilename = params.suggestedFilename
          },
        )

        const unsubProgress = this.cdp.Browser.on(
          'downloadProgress',
          (params) => {
            if (params.guid === guid && params.state === 'completed') {
              cleanUp()
              resolve({
                filePath: `${downloadPath}/${guid}`,
                suggestedFilename,
              })
            }
            if (params.guid === guid && params.state === 'canceled') {
              cleanUp()
              reject(new Error('Download was canceled'))
            }
          },
        )

        const cleanUp = () => {
          clearTimeout(timeout)
          unsubBegin()
          unsubProgress()
          this.cdp.Browser.setDownloadBehavior({ behavior: 'default' }).catch(
            () => {},
          )
        }

        this.click(page, element).catch((err) => {
          cleanUp()
          reject(err)
        })
      },
    )
  }

  // --- Windows ---

  async listWindows(): Promise<WindowInfo[]> {
    const result = await this.cdp.Browser.getWindows()
    return result.windows as WindowInfo[]
  }

  async createWindow(opts?: { hidden?: boolean }): Promise<WindowInfo> {
    const result = await this.cdp.Browser.createWindow({
      ...(opts?.hidden !== undefined && { hidden: opts.hidden }),
    })
    return result.window as WindowInfo
  }

  async closeWindow(windowId: number): Promise<void> {
    await this.cdp.Browser.closeWindow({ windowId })
  }

  async activateWindow(windowId: number): Promise<void> {
    await this.cdp.Browser.activateWindow({ windowId })
  }

  async showPage(
    page: number,
    opts?: { windowId?: number; index?: number; activate?: boolean },
  ): Promise<PageInfo> {
    const info = this.pages.get(page)
    if (!info)
      throw new Error(
        `Unknown page ${page}. Use list_pages to see available pages.`,
      )

    const result = await this.cdp.Browser.showTab({
      tabId: info.tabId,
      ...(opts?.windowId !== undefined && { windowId: opts.windowId }),
      ...(opts?.index !== undefined && { index: opts.index }),
      ...(opts?.activate !== undefined && { activate: opts.activate }),
    })

    const tab = result.tab as TabInfo
    const updated: PageInfo = {
      ...info,
      isHidden: tab.isHidden,
      isActive: tab.isActive,
      windowId: tab.windowId,
      index: tab.index,
    }
    this.pages.set(page, updated)
    return updated
  }

  async movePage(
    page: number,
    opts?: { windowId?: number; index?: number },
  ): Promise<PageInfo> {
    const info = this.pages.get(page)
    if (!info)
      throw new Error(
        `Unknown page ${page}. Use list_pages to see available pages.`,
      )

    const result = await this.cdp.Browser.moveTab({
      tabId: info.tabId,
      ...(opts?.windowId !== undefined && { windowId: opts.windowId }),
      ...(opts?.index !== undefined && { index: opts.index }),
    })

    const tab = result.tab as TabInfo
    const updated: PageInfo = {
      ...info,
      windowId: tab.windowId,
      index: tab.index,
    }
    this.pages.set(page, updated)
    return updated
  }

  // --- Bookmarks ---

  async getBookmarks(): Promise<BookmarkNode[]> {
    return bookmarks.getBookmarks(this.cdp)
  }

  async createBookmark(params: {
    title: string
    url?: string
    parentId?: string
  }): Promise<BookmarkNode> {
    return bookmarks.createBookmark(this.cdp, params)
  }

  async removeBookmark(id: string): Promise<void> {
    return bookmarks.removeBookmark(this.cdp, id)
  }

  async updateBookmark(
    id: string,
    changes: { url?: string; title?: string },
  ): Promise<BookmarkNode> {
    return bookmarks.updateBookmark(this.cdp, id, changes)
  }

  async moveBookmark(
    id: string,
    destination: { parentId?: string; index?: number },
  ): Promise<BookmarkNode> {
    return bookmarks.moveBookmark(this.cdp, id, destination)
  }

  async searchBookmarks(query: string): Promise<BookmarkNode[]> {
    return bookmarks.searchBookmarks(this.cdp, query)
  }

  // --- History ---

  async searchHistory(
    query: string,
    maxResults?: number,
  ): Promise<HistoryEntry[]> {
    return history.searchHistory(this.cdp, query, maxResults)
  }

  async getRecentHistory(maxResults?: number): Promise<HistoryEntry[]> {
    return history.getRecentHistory(this.cdp, maxResults)
  }

  async deleteHistoryUrl(url: string): Promise<void> {
    return history.deleteUrl(this.cdp, url)
  }

  async deleteHistoryRange(startTime: number, endTime: number): Promise<void> {
    return history.deleteRange(this.cdp, startTime, endTime)
  }

  // --- Tab Groups ---

  private resolvePageIdsToTabIds(pageIds: number[]): number[] {
    return pageIds.map((pageId) => {
      const info = this.pages.get(pageId)
      if (!info)
        throw new Error(
          `Unknown page ${pageId}. Use list_pages to see available pages.`,
        )
      return info.tabId
    })
  }

  async listTabGroups(): Promise<
    (Omit<TabGroup, 'tabIds'> & { pageIds: number[] })[]
  > {
    await this.listPages()
    const groups = await tabGroups.listTabGroups(this.cdp)

    const tabToPage = new Map<number, number>()
    for (const info of this.pages.values()) {
      tabToPage.set(info.tabId, info.pageId)
    }

    return groups.map((group) => {
      const { tabIds, ...rest } = group
      return {
        ...rest,
        pageIds: tabIds
          .map((tabId) => tabToPage.get(tabId))
          .filter((id): id is number => id !== undefined),
      }
    })
  }

  async groupTabs(
    pageIds: number[],
    opts?: { title?: string; groupId?: string },
  ): Promise<Omit<TabGroup, 'tabIds'> & { pageIds: number[] }> {
    await this.listPages()
    const tabIds = this.resolvePageIdsToTabIds(pageIds)
    const group = await tabGroups.groupTabs(this.cdp, tabIds, opts)

    const tabToPage = new Map<number, number>()
    for (const info of this.pages.values()) {
      tabToPage.set(info.tabId, info.pageId)
    }

    const { tabIds: groupTabIds, ...rest } = group
    return {
      ...rest,
      pageIds: groupTabIds
        .map((tabId) => tabToPage.get(tabId))
        .filter((id): id is number => id !== undefined),
    }
  }

  async updateTabGroup(
    groupId: string,
    opts: { title?: string; color?: string; collapsed?: boolean },
  ): Promise<TabGroup> {
    return tabGroups.updateTabGroup(this.cdp, groupId, opts)
  }

  async ungroupTabs(pageIds: number[]): Promise<void> {
    await this.listPages()
    const tabIds = this.resolvePageIdsToTabIds(pageIds)
    return tabGroups.ungroupTabs(this.cdp, tabIds)
  }

  async closeTabGroup(groupId: string): Promise<void> {
    return tabGroups.closeTabGroup(this.cdp, groupId)
  }

  // --- Console ---

  async getConsoleLogs(
    page: number,
    opts?: GetConsoleLogsOptions,
  ): Promise<GetConsoleLogsResult> {
    await this.resolveSession(page)
    return this.consoleCollector.getLogs(page, opts)
  }
}
