import { BrowserWindow, type Session, type WebContents } from 'electron'
import { belongsToConnection, toolOAuthClient, type Connection } from '../shared/connections'
import { connectionHeaders } from '../shared/connectionHeaders'

// Electron keeps only one onBeforeSendHeaders listener per session. Handle the
// sign-in window here so custom gateway headers keep their usual scope.
const authorizations = new WeakMap<WebContents, { url: string; bearer: string }>()

export function configureAccessHeaders(profile: Session, connection: Connection): void {
  const scoped = { ...connection, headers: { ...connection.headers } }
  const names = new Set(Object.keys(scoped.headers))
  const filter: Electron.WebRequestFilter = { urls: ['<all_urls>'] }
  if (!names.size) filter.types = ['mainFrame']
  profile.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const auth =
      details.resourceType === 'mainFrame' && details.webContents
        ? authorizations.get(details.webContents)
        : undefined
    if (!names.size && !auth) return callback({})
    // Redirects can carry custom headers forward, so strip them before reapplying the scope.
    const headers = Object.fromEntries(
      Object.entries(details.requestHeaders).filter(
        ([name, value]) =>
          !names.has(name.toLowerCase()) &&
          !(auth && name.toLowerCase() === 'authorization' && value === auth.bearer)
      )
    )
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
