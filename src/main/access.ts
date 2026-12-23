import { BrowserWindow, type Session, type WebContents } from 'electron'
import { belongsToConnection, toolOAuthClient, type Connection } from '../shared/connections'
import { connectionHeaders } from '../shared/connectionHeaders'
import type { Credential } from './store'

type MediaRequest = Pick<
  Electron.OnBeforeSendHeadersListenerDetails,
  'id' | 'resourceType' | 'webContents' | 'frame' | 'initiatorOrigin' | 'method' | 'url'
>

// Each connection has its own Chromium session. Only the registered WebUI
// guest can authenticate media, never a provider or tool popup in that session.
export class MediaAccess {
  private readonly requests = new Set<number>()

  constructor(
    private readonly guest: WebContents,
    private readonly connectionURL: string,
    private readonly credential: () => Credential | undefined
  ) {}

  finish(id: number): void {
    this.requests.delete(id)
  }

  apply(request: MediaRequest, headers: Record<string, string>): void {
    const { id, resourceType, webContents, frame, method, initiatorOrigin } = request
    // Chromium keeps the request ID across redirects. Strip our header even
    // after sign-out or token rotation, without retaining the token itself.
    if (this.requests.delete(id)) {
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization') delete headers[name]
      }
      return
    }
    if (
      (resourceType !== 'image' && resourceType !== 'media') ||
      method !== 'GET' ||
      webContents !== this.guest ||
      this.guest.isDestroyed() ||
      !frame ||
      frame !== this.guest.mainFrame ||
      Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')
    )
      return

    if (!URL.canParse(request.url) || !URL.canParse(frame.url)) return
    const page = new URL(frame.url)
    const target = new URL(request.url)
    const root = new URL(this.connectionURL)
    const base = root.pathname.replace(/\/+$/, '')
    const prefix = base + '/api/v1/'
    if (
      initiatorOrigin !== root.origin ||
      page.origin !== root.origin ||
      (page.pathname !== base && !page.pathname.startsWith(base + '/')) ||
      target.origin !== root.origin ||
      target.username ||
      target.password ||
      !target.pathname.startsWith(prefix) ||
      !/^(?:users\/[\w.-]+\/profile\/image|models\/model\/profile\/image|files\/[\w.-]+\/content)\/?$/.test(
        target.pathname.slice(prefix.length)
      )
    )
      return
    const access = this.credential()
    if (
      !access?.token ||
      access.embedded ||
      (access.expiresAt !== null && access.expiresAt <= Date.now() / 1000)
    )
      return
    headers.Authorization = 'Bearer ' + access.token
    this.requests.add(id)
  }
}

export const mediaAccess = new WeakMap<Session, MediaAccess>()

// Electron keeps only one onBeforeSendHeaders listener per session. Handle the
// sign-in window here so custom gateway headers keep their usual scope.
const authorizations = new WeakMap<WebContents, { url: string; bearer: string }>()

export function configureAccessHeaders(profile: Session, connection: Connection): void {
  const scoped = { ...connection, headers: { ...connection.headers } }
  const names = new Set(Object.keys(scoped.headers))
  const filter: Electron.WebRequestFilter = { urls: ['<all_urls>'] }
  if (!names.size) filter.types = ['mainFrame', 'image', 'media']
  profile.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const auth =
      details.resourceType === 'mainFrame' && details.webContents
        ? authorizations.get(details.webContents)
        : undefined
    const media =
      details.resourceType === 'image' || details.resourceType === 'media'
        ? mediaAccess.get(profile)
        : undefined
    if (!names.size && !auth && !media) return callback({})
    // Redirects can carry custom headers forward, so strip them before reapplying the scope.
    const headers = Object.fromEntries(
      Object.entries(details.requestHeaders).filter(
        ([name, value]) =>
          !names.has(name.toLowerCase()) &&
          !(auth && name.toLowerCase() === 'authorization' && value === auth.bearer)
      )
    )
    media?.apply(details, headers)
    if (auth && details.method === 'GET' && details.url === auth.url) {
      headers.Authorization = auth.bearer
      auth.url = '' // Only the first request, even if a provider navigates back here.
    }
    callback({ requestHeaders: { ...headers, ...connectionHeaders(scoped, details.url) } })
  })
}

export function isAccessLogin(address: string, connectionURL: string): boolean {
  try {
    const url = new URL(address)
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      (/^[^.]+\.cloudflareaccess\.com$/.test(url.hostname) ||
        url.origin === new URL(connectionURL).origin) &&
      /^\/cdn-cgi\/access\/login(?:\/|$)/.test(url.pathname)
    )
  } catch {
    return false
  }
}

const webuiCookies = new Set([
  'token',
  'refresh_token',
  'mfa_challenge',
  'device_cookie',
  'oauth_session_id',
  'oauth_id_token',
  'owui-session',
  'oui-session'
])

export async function accessCookies(profile: Session, url: string): Promise<Electron.Cookie[]> {
  // Native requests may need gateway cookies, but must never carry WebUI credentials.
  const cookies = await profile.cookies.get({ url })
  return cookies.filter(({ name }) => !webuiCookies.has(name))
}

export async function accessHeaders(
  profile: Session,
  url: string,
  connection: Connection
): Promise<Record<string, string>> {
  const cookies = await accessCookies(profile, url)
  return {
    ...connectionHeaders(connection, url),
    ...(cookies.length
      ? { Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') }
      : {})
  }
}

export async function signInToAccess(
  connection: Connection,
  profile: Session,
  address: string
): Promise<void> {
  if (!isAccessLogin(address, connection.url)) throw new Error('Invalid Access login address.')
  if (!(await signInWindow(connection, profile))) throw new Error('Access sign-in cancelled.')
}

interface ToolSignIn {
  parent: BrowserWindow
  signal: AbortSignal
  client: string
  url: string
  token?: string
}

// Access and tool providers can open additional login windows. Keep them in
// the same cookie jar as WebUI, without giving them the guest preload.
export async function signInWindow(
  connection: Connection,
  profile: Session,
  tool?: ToolSignIn
): Promise<boolean> {
  const webPreferences = {
    session: profile,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false
  }
  const window = new BrowserWindow({
    parent: tool?.parent,
    width: 600,
    height: 760,
    autoHideMenuBar: true,
    title: 'Sign in to ' + new URL(connection.url).host,
    webPreferences
  })
  const windows = new Map<number, BrowserWindow>()
  const { promise, resolve, reject } = Promise.withResolvers<boolean>()
  const cancel = (): void => resolve(false)
  const timer = setTimeout(() => reject(new Error('Sign-in timed out.')), 600000)
  const allowed = (url: string): boolean =>
    url.startsWith('https://') || (!!tool && url.startsWith('http://'))
  const navigate = (event: Electron.Event, url: string): void => {
    if (!allowed(url) && !belongsToConnection(url, connection.url)) event.preventDefault()
  }
  const isWebUIRoot = (url: URL): boolean =>
    !url.username &&
    !url.password &&
    url.origin + url.pathname.replace(/\/$/, '') === connection.url
  const attach = (popup: BrowserWindow): void => {
    const contents = popup.webContents
    const id = contents.id
    windows.set(id, popup)
    popup.once('closed', () => windows.delete(id))
    contents.on('will-navigate', navigate)
    contents.on('will-redirect', navigate)
    contents.setWindowOpenHandler(({ url }) =>
      url === 'about:blank' || allowed(url)
        ? { action: 'allow', overrideBrowserWindowOptions: { webPreferences } }
        : { action: 'deny' }
    )
    contents.on('did-create-window', attach)
    contents.on('did-navigate', (_event, url, status) => {
      if (!belongsToConnection(url, connection.url)) return
      if (!tool && !/^\/cdn-cgi\/access(?:\/|$)/.test(new URL(url).pathname)) resolve(true)
      if (
        tool &&
        (status >= 400 ||
          isWebUIRoot(new URL(url)) ||
          toolOAuthClient(connection.url, url, 'callback'))
      )
        reject(new Error('Tool sign-in failed.'))
    })
    contents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (mainFrame && code !== -3) reject(new Error(description))
    })
  }
  attach(window)
  window.once('close', cancel)
  window.once('closed', cancel)
  if (tool) {
    tool.signal.addEventListener('abort', cancel)
    if (tool.token)
      authorizations.set(window.webContents, { url: tool.url, bearer: 'Bearer ' + tool.token })

    // Only the matching client's callback redirect can complete this flow.
    // WebUI stores the tool token server-side and redirects to / or /?error=.
    profile.webRequest.onBeforeRedirect(
      { urls: ['<all_urls>'], types: ['mainFrame'] },
      (details) => {
        if (!details.webContentsId || !windows.has(details.webContentsId)) return
        const client = toolOAuthClient(connection.url, details.url, 'callback')
        if (!client) return
        const target = new URL(details.redirectURL)
        if (client === tool.client && isWebUIRoot(target) && !target.searchParams.has('error'))
          resolve(true)
        else reject(new Error('Tool sign-in failed.'))
      }
    )
  }
  try {
    void window.loadURL(tool?.url ?? connection.url).catch((error) => {
      if (error.code !== 'ERR_ABORTED') reject(error)
    })
    return await promise
  } finally {
    clearTimeout(timer)
    if (tool) {
      tool.signal.removeEventListener('abort', cancel)
      profile.webRequest.onBeforeRedirect(null)
    }
    for (const popup of windows.values()) if (!popup.isDestroyed()) popup.destroy()
  }
}
