import log from 'electron-log'
import { t } from './i18n'
import { BrowserWindow, dialog, shell } from 'electron'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { json } from 'node:stream/consumers'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  belongsToConnection,
  endpoint,
  requiresDeviceConfirmation,
  type AccessToken,
  type Connection,
  type ConnectionDetails
} from '../shared/connections'
import { Store, type Credential } from './store'
import { certificateError, connectionSession, connectionTLS, inspectCertificate } from './network'
import { accessHeaders, mediaAccess, MediaAccess } from './access'

interface LoginConfig {
  features?: { auth_sessions?: boolean }
  oauth?: { providers?: Record<string, unknown> }
}

interface SessionResponse {
  session_id: string
  token: string
  expires_at: number
  refresh_token: string
  refresh_expires_at: number
}

export function confirmationPopup(connection: Connection, url: string): boolean {
  if (!belongsToConnection(url, connection.url)) return false
  const root = new URL(endpoint(connection.url, 'oauth/')).pathname
  const path = new URL(url).pathname
  return path.startsWith(root) && /^[a-zA-Z0-9_-]+\/reauth$/.test(path.slice(root.length))
}

class ConfirmationRequired extends Error {}

class RequestError extends Error {
  constructor(readonly status: number) {
    super(
      status === 401 || status === 403 ? 'Sign in again.' : 'WebUI request failed (' + status + ').'
    )
  }
}

function failureCode(error: unknown): string | number {
  if (error instanceof RequestError) return error.status
  const code = (error as NodeJS.ErrnoException)?.code
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'unknown'
}

export class Sessions {
  readonly features = new Map<string, { tether: boolean; auth_sessions: boolean }>()
  private pending = new Map<string, Promise<AccessToken | null>>()
  private versions = new Map<string, number>()
  private browsers = new Map<string, () => void>()
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private store: Store,
    private changed: (id: string, access: AccessToken | null) => void,
    private failed: (id: string, message: string, signIn?: boolean) => void
  ) {}

  private connection(id: string): Connection {
    const connection = this.store.connections.find((item) => item.id === id)
    if (!connection) throw new Error('Unknown connection')
    return connection
  }

  private async request<T>(
    id: string,
    path: string,
    token?: string,
    body?: unknown,
    method?: string,
    omitCookies = false
  ): Promise<T> {
    const connection = this.connection(id)
    // Chromium adds browser Fetch Metadata even to Session.fetch with cookies
    // omitted. Use the native transport for bearer operations, as the relay does.
    const url = new URL(endpoint(connection.url, path))
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const headers = await accessHeaders(connectionSession(connection), url.href, connection)
    if (omitCookies) delete headers.Cookie
    const data = body === undefined ? undefined : JSON.stringify(body)
    return new Promise<T>((resolve, reject) => {
      const request = send(
        url,
        {
          ...connectionTLS(connection),
          method: method ?? (data === undefined ? 'GET' : 'POST'),
          headers: {
            ...headers,
            ...(token ? { Authorization: 'Bearer ' + token } : {}),
            ...(data === undefined
              ? {}
              : {
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(data)
                })
          },
          signal: AbortSignal.timeout(20000)
        },
        (response) => {
          const status = response.statusCode ?? 0
          if (status < 200 || status >= 300) {
            response.resume()
            reject(new RequestError(status))
            return
          }
          // Never include response contents (which can contain credentials) in errors.
          void json(response).then(
            (value) => resolve(value as T),
            () => reject(new Error('Invalid WebUI session response.'))
          )
        }
      )
      request.on('error', reject)
      request.end(data)
    }).catch((error) => {
      // The last segment of a revocation path is a session identifier.
      const route = method === 'DELETE' ? 'api/v1/auths/sessions/:id' : path
      const code = failureCode(error)
      log.warn('[connection] Node request failed', url.host, route, code)
      if (
        typeof code === 'string' &&
        /CERT|ISSUER|SELF_SIGNED|UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(code)
      )
        throw certificateError(url.host)
      throw error
    })
  }

  private unchanged(id: string, version: number): void {
    this.connection(id)
    if ((this.versions.get(id) ?? 0) !== version) throw new Error('Login was cancelled')
  }

  private async accept(
    id: string,
    response: SessionResponse,
    userId: string,
    version: number,
    embedded = false,
    renewedAt?: number
  ): Promise<AccessToken> {
    this.unchanged(id, version)
    if (
      !response.token ||
      !response.refresh_token ||
      !response.session_id ||
      !Number.isFinite(response.expires_at)
    ) {
      throw new Error('Invalid session response')
    }
    const previous = this.store.credentials[id]
    const credential: Credential = {
      userId,
      sessionId: response.session_id,
      token: response.token,
      expiresAt: response.expires_at,
      refreshToken: response.refresh_token,
      refreshExpiresAt: response.refresh_expires_at,
      renewedAt,
      embedded
    }
    this.store.credentials[id] = credential
    try {
      await this.store.saveCredentials()
    } catch (error) {
      // Keep the pending refresh recoverable if saving its replacement fails.
      if (this.store.credentials[id] === credential) {
        if (previous) this.store.credentials[id] = previous
        else delete this.store.credentials[id]
      }
      throw error
    }
    this.unchanged(id, version)
    const access = { token: response.token, expiresAt: response.expires_at }
    this.changed(id, access)
    return access
  }

  // Use the same native transport and gateway headers as the device exchange and
  // websocket. A browser fetch can apply browser session policy or cached config.
  async relayEnabled(id: string, token: string): Promise<boolean> {
    const config = await this.request<{ features?: { tether?: boolean; auth_sessions?: boolean } }>(
      id,
      'api/config',
      token
    )
    const tether = config.features?.tether === true
    if (this.credential(id)?.token === token)
      this.features.set(id, { tether, auth_sessions: config.features?.auth_sessions === true })
    return tether
  }

  async signedIn(id: string, token: string): Promise<AccessToken> {
    if (typeof token !== 'string' || !token || token.length > 16384)
      throw new Error('Invalid token')
    const existing = this.store.credentials[id]
    if (existing?.token === token && existing.sessionId)
      return { token, expiresAt: existing.expiresAt }
    const version = this.versions.get(id) ?? 0
    const info = await this.request<{ id: string; role: string; expires_at: number | null }>(
      id,
      'api/v1/auths/',
      token
    )
    this.unchanged(id, version)
    if (!['user', 'admin'].includes(info.role)) throw new Error('Account approval is required.')
    if (existing && existing.userId !== info.id)
      throw new Error('Sign out before changing accounts.')
    const config = await this.request<{ features?: { auth_sessions?: boolean } }>(
      id,
      'api/config',
      token
    )
    this.unchanged(id, version)
    if (config.features?.auth_sessions) {
      const response = await this.request<SessionResponse>(id, 'api/v1/auths/sessions', token, {
        name: this.store.effectiveDeviceName
      })
      return this.accept(id, response, info.id, version)
    }
    this.store.credentials[id] = { userId: info.id, token, expiresAt: info.expires_at }
    await this.store.saveCredentials()
    this.unchanged(id, version)
    const access = { token, expiresAt: info.expires_at }
    this.changed(id, access)
    return access
  }

  refresh(id: string, force = false): Promise<AccessToken | null> {
    const pending = this.pending.get(id)
    if (pending) return pending
    const operation = this.renew(id, force).finally(() => {
      if (this.pending.get(id) === operation) this.pending.delete(id)
    })
    this.pending.set(id, operation)
    return operation
  }

  private async renew(id: string, force: boolean): Promise<AccessToken | null> {
    const current = this.store.credentials[id]
    if (!current) return null
    const version = this.versions.get(id) ?? 0
    try {
      // An upgraded server may reject the saved token before it can issue a session.
      if (!current.sessionId) return await this.signedIn(id, current.token)
      if (
        !force &&
        !current.refreshRequestId &&
        (current.expiresAt === null || current.expiresAt > Date.now() / 1000 + 90)
      ) {
        return { token: current.token, expiresAt: current.expiresAt }
      }
      if (!current.refreshToken) return { token: current.token, expiresAt: current.expiresAt }
      current.refreshRequestId ??= randomUUID()
      // Persist before sending so a restart can repeat the exact rotation request.
      await this.store.saveCredentials()
      this.unchanged(id, version)
      const response = await this.request<SessionResponse>(
        id,
        'api/v1/auths/sessions/refresh',
        undefined,
        {
          refresh_token: current.refreshToken,
          request_id: current.refreshRequestId
        }
      )
      return await this.accept(id, response, current.userId, version, current.embedded, Date.now())
    } catch (error) {
      log.warn('[session] Renewal failed', id, failureCode(error))
      if (
        error instanceof RequestError &&
        [401, 403].includes(error.status) &&
        this.store.credentials[id] === current
      ) {
        this.unchanged(id, version)
        await this.signedOut(id, false)
      }
      throw error
    }
  }

  async signedOut(id: string, revoke = true): Promise<void> {
    const credential = this.store.credentials[id]
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1)
    this.browsers.get(id)?.()
    this.pending.delete(id)
    this.features.delete(id)
    delete this.store.credentials[id]
    this.changed(id, null)
    await this.store.saveCredentials()
    if (revoke && credential?.sessionId) {
      await this.request(
        id,
        'api/v1/auths/sessions/' + credential.sessionId,
        credential.token,
        undefined,
        'DELETE'
      ).catch(() => {
        this.failed(id, 'Signed out locally. WebUI was unavailable for session revocation.')
      })
    }
  }

  // Only a successful sign-in in this connection's own main frame can start
  // an embedded grant. Challenge and anonymous refresh responses set no session.
  watchSignIn(connection: Connection, guest: Electron.WebContents): void {
    const profile = guest.session
    const root = endpoint(connection.url, 'api/v1/auths/')
    const paths = new Set([
      'signin',
      'signup',
      'ldap',
      'mfa/verify',
      'mfa/enroll/confirm',
      'sessions/refresh/browser'
    ])
    const media = new MediaAccess(guest, connection.url, () => this.credential(connection.id))
    mediaAccess.set(profile, media)
    profile.webRequest.onErrorOccurred(({ id }) => media.finish(id))
    profile.webRequest.onCompleted((details) => {
      media.finish(details.id)
      if (
        guest.isDestroyed() ||
        details.webContentsId !== guest.id ||
        details.frame !== guest.mainFrame ||
        !belongsToConnection(guest.getURL(), connection.url) ||
        details.method !== 'POST' ||
        details.statusCode !== 200 ||
        !details.url.startsWith(root) ||
        !paths.has(details.url.slice(root.length)) ||
        (details.url === root + 'sessions/refresh/browser' &&
          this.store.credentials[connection.id]) ||
        this.browsers.has(connection.id)
      )
        return
      // Bound logins issue the access cookie only after the first successful
      // browser refresh. That response is already watched above.
      if (
        Object.entries(details.responseHeaders ?? {}).some(
          ([name, values]) =>
            name.toLowerCase() === 'x-webui-session-binding' && values.includes('required')
        )
      )
        return
      const version = this.versions.get(connection.id) ?? 0
      void this.signInWithBrowser(connection.id).catch((error) => {
        if (!guest.isDestroyed() && version === (this.versions.get(connection.id) ?? 0))
          this.failed(connection.id, String(error), true)
      })
    })
    guest.once('destroyed', () => {
      if (mediaAccess.get(profile) !== media) return
      mediaAccess.delete(profile)
      profile.webRequest.onErrorOccurred(null)
      profile.webRequest.onCompleted(null)
    })
  }

  // The connection profile supplies HttpOnly cookies only for identity and approval.
  // The verifier and all native credentials stay in the main process.
  private async browserRequest<T>(connection: Connection, sessionId?: string): Promise<T> {
    const path = sessionId ? 'sessions/' + encodeURIComponent(sessionId) + '/authorize' : ''
    const host = new URL(connection.url).host
    const route = sessionId ? 'api/v1/auths/sessions/:id/authorize' : 'api/v1/auths/'
    const response = await connectionSession(connection)
      .fetch(endpoint(connection.url, 'api/v1/auths/' + path), {
        method: sessionId ? 'POST' : 'GET',
        credentials: 'include',
        headers: { Origin: new URL(connection.url).origin },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(20000)
      })
      .catch((error) => {
        const code = /net::(ERR_[A-Z0-9_]+)/.exec(String(error))?.[1] ?? failureCode(error)
        log.warn('[connection] Chromium request failed', host, route, code)
        if (String(code).startsWith('ERR_CERT_')) throw certificateError(host)
        throw error
      })
    if (!response.ok) log.warn('[connection] Chromium request failed', host, route, response.status)
    if (sessionId && response.status === 403) {
      const error = await response.json().catch(() => null)
      if (requiresDeviceConfirmation(error?.detail)) throw new ConfirmationRequired()
    }
    if (!response.ok) throw new RequestError(response.status)
    return response.json() as Promise<T>
  }

  // Automatic mode only hands off providers reachable without gateway headers
  // or cookies. A browser explicitly chosen by the user must authenticate itself.
  private async browserProviders(connection: Connection, config: LoginConfig): Promise<string[]> {
    if (!config.features?.auth_sessions || connection.signInMethod === 'embedded') return []
    const providers = Object.keys(config.oauth?.providers ?? {})
    if (connection.signInMethod === 'browser' || !providers.length) return providers
    if (Object.keys(connection.headers ?? {}).length) return []
    const headers = await accessHeaders(
      connectionSession(connection),
      endpoint(connection.url, 'api/config'),
      connection
    )
    if (!headers.Cookie) return providers
    const anonymous = await this.request<LoginConfig>(
      connection.id,
      'api/config',
      undefined,
      undefined,
      'GET',
      true
    ).catch(() => null)
    if (!anonymous?.features?.auth_sessions) return []
    return providers.filter((provider) => Object.hasOwn(anonymous.oauth?.providers ?? {}, provider))
  }

  async details(id: string): Promise<ConnectionDetails> {
    const connection = this.connection(id)
    const version = this.versions.get(id) ?? 0
    const details: ConnectionDetails = { renewedAt: this.credential(id)?.renewedAt }
    const certificate = inspectCertificate(connection).catch(() => undefined)
    try {
      const config = await this.request<LoginConfig>(id, 'api/config')
      this.unchanged(id, version)
      details.config = {
        sessions: config.features?.auth_sessions === true,
        providers: Object.keys(config.oauth?.providers ?? {}),
        browserProviders: await this.browserProviders(connection, config)
      }
    } catch (error) {
      details.error = error instanceof Error ? error.message : 'Could not reach WebUI.'
    }
    details.certificate = await certificate
    this.unchanged(id, version)
    return details
  }

  async signInWithBrowser(id: string, provider?: string, parent?: BrowserWindow): Promise<boolean> {
    if (this.browsers.has(id)) throw new Error('Browser sign-in is already open.')
    const version = this.versions.get(id) ?? 0
    const connection = this.connection(id)
    const profile = connectionSession(connection)
    const host = new URL(connection.url).host
    log.info('[auth] Sign-in starting', host, provider ? 'OAuth' : 'embedded')
    if (provider !== undefined && connection.signInMethod === 'embedded') return false
    let embeddedUser: string | undefined
    if (provider === undefined) {
      const cookies = await profile.cookies.get({
        url: endpoint(connection.url, 'api/v1/auths/'),
        name: 'refresh_token',
        httpOnly: true
      })
      if (!cookies.length) return false
      // Transitional servers set HttpOnly cookies AND return a bearer to WebUI.
      // Their existing signedIn(token) bridge owns the login. Do not pair twice.
      const identity = await this.browserRequest<{ id: string; role: string; token?: string }>(
        connection
      )
      this.unchanged(id, version)
      if (identity.token || !identity.id || !['admin', 'user'].includes(identity.role)) return false
      const current = this.store.credentials[id]
      if (current) {
        if (current.userId === identity.id) return true
        await this.signedOut(id)
        throw new Error('Sign out before changing accounts.')
      }
      embeddedUser = identity.id
    }
    const config = await this.request<LoginConfig>(id, 'api/config')
    this.unchanged(id, version)
    log.info('[auth] Sign-in server capabilities', host, {
      auth_sessions: config.features?.auth_sessions === true
    })
    // A legacy server cannot complete a native device grant.
    if (!config.features?.auth_sessions) return false
    if (provider !== undefined) {
      if (!Object.hasOwn(config.oauth?.providers ?? {}, provider))
        throw new Error('This WebUI does not support this sign-in provider.')
      const providers = await this.browserProviders(connection, config)
      this.unchanged(id, version)
      if (!providers.includes(provider)) return false
    }
    if (this.browsers.has(id)) return false
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(32).toString('base64url')
    const path = '/callback/' + randomBytes(24).toString('base64url')
    const server = createServer()
    server.requestTimeout = 5000
    server.headersTimeout = 5000
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    // Another login may have finished its own preflight while the port was binding.
    if (this.browsers.has(id)) {
      server.close()
      return false
    }
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Could not open sign-in callback')
    const redirectURI = 'http://127.0.0.1:' + address.port + path
    let confirmation: BrowserWindow | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const callback = new Promise<string>((resolve, reject) => {
        this.browsers.set(id, () => reject(new Error('Browser sign-in cancelled')))
        timer = setTimeout(() => {
          log.warn('[auth] Sign-in timed out', host)
          reject(new Error('Browser sign-in timed out'))
        }, 600000)
        server.on('error', reject)
        let consumed = false
        server.on('request', (request, response) => {
          const url = new URL(request.url ?? '/', redirectURI)
          const returnedState = url.searchParams.get('state') ?? ''
          const code = url.searchParams.get('code')
          if (
            consumed ||
            request.method !== 'GET' ||
            url.pathname !== path ||
            Buffer.byteLength(returnedState) !== Buffer.byteLength(state) ||
            !timingSafeEqual(Buffer.from(returnedState), Buffer.from(state)) ||
            !code ||
            code.length > 8192
          ) {
            response.writeHead(400).end('Invalid sign-in callback.')
            return
          }
          consumed = true
          response.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'",
            'Referrer-Policy': 'no-referrer'
          })
          response.end('Return to Tether to finish signing in. You can close this tab.')
          resolve(code)
        })
      })
      // Attach a rejection handler before network setup, which can itself fail.
      void callback.catch(() => {})
      this.unchanged(id, version)
      log.info('[auth] Sign-in requesting device session', host)
      const pending = await this.request<{ session_id: string }>(
        id,
        'api/v1/auths/sessions/requests',
        undefined,
        {
          name: this.store.effectiveDeviceName,
          redirect_uri: redirectURI,
          state,
          code_challenge: createHash('sha256').update(verifier).digest('base64url')
        }
      )
      this.unchanged(id, version)
      let code: string
      if (provider !== undefined) {
        if (!parent || parent.isDestroyed()) throw new Error('Sign-in window closed.')
        const address =
          endpoint(connection.url, 'auth/sessions/' + encodeURIComponent(pending.session_id)) +
          '?provider=' +
          encodeURIComponent(provider)
        const prompt = new AbortController()
        try {
          for (;;) {
            log.info('[auth] Sign-in opening system browser', host, '/auth/sessions/:id')
            await shell.openExternal(address).catch((error) => {
              log.warn('[auth] Sign-in browser failed to open', host, failureCode(error))
              throw new Error(
                'Could not open your browser. Check your default browser and try again.'
              )
            })
            if (parent.isDestroyed()) throw new Error('Sign-in window closed.')
            const result = await Promise.race([
              callback,
              dialog.showMessageBox(parent, {
                message: t('dialogs.continueInBrowser'),
                detail: host,
                buttons: [t('dialogs.openAgain'), t('common.cancel')],
                cancelId: 1,
                signal: prompt.signal
              })
            ])
            if (typeof result === 'string') {
              log.info('[auth] Sign-in browser callback received', host)
              code = result
              break
            }
            if (result.response !== 0) {
              log.info('[auth] Sign-in cancelled', host)
              return true
            }
          }
        } finally {
          prompt.abort()
        }
      } else {
        try {
          const result = await this.browserRequest<{ redirect_uri: string }>(
            connection,
            pending.session_id
          )
          const redirect = new URL(result.redirect_uri)
          const value = redirect.searchParams.get('code')
          if (
            redirect.origin + redirect.pathname !== redirectURI ||
            redirect.username ||
            redirect.password ||
            redirect.hash ||
            redirect.searchParams.get('state') !== state ||
            !value ||
            value.length > 8192
          )
            throw new Error('Invalid WebUI sign-in callback.')
          code = value
        } catch (error) {
          if (!(error instanceof ConfirmationRequired)) throw error
          this.unchanged(id, version)
          // WebUI may require device approval, reauthentication, or both.
          // Resume this same PKCE request in its profile, without a native bridge.
          const webPreferences = {
            session: profile,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false
          }
          confirmation = new BrowserWindow({
            width: 352,
            height: 320,
            useContentSize: true,
            webPreferences
          })
          const cancel = this.browsers.get(id)
          if (cancel) confirmation.once('closed', cancel)
          confirmation.webContents.setWindowOpenHandler(({ url }) =>
            confirmationPopup(connection, url)
              ? { action: 'allow', overrideBrowserWindowOptions: { webPreferences } }
              : { action: 'deny' }
          )
          await confirmation.loadURL(
            endpoint(connection.url, 'auth/sessions/' + encodeURIComponent(pending.session_id))
          )
          code = await callback
        }
      }
      this.unchanged(id, version)
      log.info('[auth] Sign-in exchanging code', host)
      const result = await this.request<SessionResponse>(
        id,
        'api/v1/auths/sessions/exchange',
        undefined,
        {
          session_id: pending.session_id,
          code,
          code_verifier: verifier,
          redirect_uri: redirectURI
        }
      )
      this.unchanged(id, version)
      const info = await this.request<{ id: string }>(id, 'api/v1/auths/', result.token)
      const existing = this.store.credentials[id]
      this.unchanged(id, version)
      if ((existing && existing.userId !== info.id) || (embeddedUser && embeddedUser !== info.id))
        throw new Error('Sign out before changing accounts.')
      await this.accept(id, result, info.id, version, provider === undefined)
      log.info('[auth] Sign-in completed', host)
      return true
    } catch (error) {
      log.warn('[auth] Sign-in failed', host, failureCode(error))
      throw error
    } finally {
      clearTimeout(timer)
      this.browsers.delete(id)
      if (confirmation && !confirmation.isDestroyed()) confirmation.destroy()
      server.closeAllConnections()
      server.close()
    }
  }

  start(): void {
    const renew = (): void => {
      for (const id of Object.keys(this.store.credentials)) {
        void this.refresh(id).catch(() =>
          this.failed(
            id,
            this.store.credentials[id]
              ? 'Could not renew the connection. Retrying.'
              : 'Sign in again.'
          )
        )
      }
    }
    renew()
    this.timer = setInterval(renew, 30000)
  }

  stop(): void {
    clearInterval(this.timer)
    for (const cancel of this.browsers.values()) cancel()
    for (const connection of this.store.connections) {
      this.versions.set(connection.id, (this.versions.get(connection.id) ?? 0) + 1)
    }
  }

  credential(id: string): Credential | undefined {
    return this.store.credentials[id]
  }
}
