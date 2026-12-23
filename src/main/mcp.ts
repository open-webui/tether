import {
  auth,
  refreshAuthorization,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens
} from '@modelcontextprotocol/client'
import { dialog, shell, type BrowserWindow } from 'electron'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { t } from './i18n'
import type { RelayDestination } from './relay'

// Stored only in the encrypted tool secrets, never in the relay advertisement.
export interface McpAuthorization {
  url: string
  client: StoredOAuthClientInformation
  discovery: OAuthDiscoveryState
  resource?: string
  tokens: StoredOAuthTokens
  expiresAt?: number
}

function secureURL(value: string | URL): URL {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('MCP OAuth requires HTTPS.')
  return url
}

const oauthFetch: typeof fetch = (input, init) => {
  secureURL(input instanceof Request ? input.url : input)
  return fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(20000) })
}

function expiration(tokens: StoredOAuthTokens): number | undefined {
  return tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000
}

export async function authorizeMcp(
  url: string,
  clientId: string,
  parent: BrowserWindow
): Promise<McpAuthorization> {
  const host = secureURL(url).host
  const state = randomBytes(32).toString('base64url')
  const server = createServer()
  const prompt = new AbortController()
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error()
    const origin = 'http://127.0.0.1:' + address.port
    const callback = Promise.withResolvers<URLSearchParams>()
    server.on('request', (request, response) => {
      const target = URL.parse(request.url ?? '', origin)
      if (
        request.method !== 'GET' ||
        request.headers.host !== address.address + ':' + address.port ||
        target?.origin !== origin ||
        target.pathname !== '/callback' ||
        target.searchParams.get('state') !== state
      ) {
        response.writeHead(400).end()
        return
      }
      response
        .writeHead(200, {
          'Content-Type': 'text/plain',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer'
        })
        .end('Return to Tether.')
      callback.resolve(target.searchParams)
    })
    let verifier = ''
    let client: StoredOAuthClientInformation | undefined
    let discovery: OAuthDiscoveryState | undefined
    let tokens: StoredOAuthTokens | undefined
    let resource: string | undefined
    const provider: OAuthClientProvider = {
      redirectUrl: origin + '/callback',
      clientMetadata: {
        client_name: 'Open WebUI Tether',
        redirect_uris: [origin + '/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      },
      state: () => state,
      clientInformation(context) {
        if (!client && clientId && context) client = { client_id: clientId, issuer: context.issuer }
        return client
      },
      saveClientInformation(value) {
        client = value
      },
      discoveryState: () => discovery,
      saveDiscoveryState(value) {
        discovery = value
      },
      saveResourceUrl(value) {
        resource = value
      },
      tokens: () => tokens,
      saveTokens(value) {
        tokens = value
      },
      codeVerifier: () => verifier,
      saveCodeVerifier(value) {
        verifier = value
      },
      redirectToAuthorization: (target) => shell.openExternal(secureURL(target).href)
    }
    const options = { serverUrl: url, fetchFn: oauthFetch }
    if ((await auth(provider, options)) !== 'REDIRECT' || parent.isDestroyed()) throw new Error()
    const timeout = AbortSignal.timeout(300000)
    const params = await Promise.race([
      callback.promise,
      dialog
        .showMessageBox(parent, {
          message: t('dialogs.continueInBrowser'),
          detail: host,
          buttons: [t('common.cancel')],
          cancelId: 0,
          signal: AbortSignal.any([prompt.signal, timeout])
        })
        .then(() => null)
    ])
    prompt.abort()
    const code = params?.get('code')
    if (!code || params?.has('error')) throw new Error()
    const result = await auth(provider, {
      ...options,
      authorizationCode: code,
      iss: params?.get('iss') ?? undefined
    })
    if (result !== 'AUTHORIZED' || !client || !discovery || !tokens) throw new Error()
    return { url, client, discovery, resource, tokens, expiresAt: expiration(tokens) }
  } catch {
    throw new Error(t('dialogs.signInFailed'))
  } finally {
    prompt.abort()
    server.close()
    server.closeAllConnections()
  }
}

const refreshing = new WeakMap<McpAuthorization, Promise<string>>()

export async function mcpAccessToken(
  url: string,
  auth: McpAuthorization | undefined,
  save: () => Promise<void>
): Promise<string> {
  if (!auth || auth.url !== url) throw new Error('Sign in to this MCP server.')
  if (auth.expiresAt === undefined || auth.expiresAt > Date.now() + 30000)
    return auth.tokens.access_token
  const pending = refreshing.get(auth)
  if (pending) return pending
  if (!auth.tokens.refresh_token) throw new Error('Sign in to this MCP server again.')
  const request = refreshAuthorization(auth.discovery.authorizationServerUrl, {
    metadata: auth.discovery.authorizationServerMetadata,
    clientInformation: auth.client,
    refreshToken: auth.tokens.refresh_token,
    resource: auth.resource,
    fetchFn: oauthFetch
  })
    .then(async (tokens) => {
      auth.tokens = { ...tokens, issuer: auth.tokens.issuer }
      auth.expiresAt = expiration(tokens)
      await save()
      return tokens.access_token
    })
    .finally(() => refreshing.delete(auth))
  refreshing.set(auth, request)
  return request
}

// The remote peer gets one logical endpoint, never an arbitrary local path.
export function mcpDestination(
  url: string,
  key: string,
  path: string,
  websocket: boolean
): RelayDestination {
  if (websocket || path !== '/') throw new Error('Invalid MCP endpoint.')
  const endpoint = new URL(url)
  return {
    url: endpoint.origin,
    path: endpoint.pathname,
    headers: key ? { Authorization: 'Bearer ' + key } : {},
    exact: true
  }
}
