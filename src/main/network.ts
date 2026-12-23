import { app, dialog, net, session, type Session } from 'electron'
import log from 'electron-log'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { join } from 'node:path'
import tls, { type ConnectionOptions } from 'node:tls'
import { addAbortSignal, Readable } from 'node:stream'
import {
  normalizeURL,
  validateConnectionURL,
  type Connection,
  type ConnectionDetails
} from '../shared/connections'
import { accessHeaders, configureAccessHeaders, isAccessLogin, signInToAccess } from './access'

export function certificateError(host: string): Error {
  return new Error(
    `Could not verify the certificate for ${host}. Check its hostname and expiry. For a private CA, ask your administrator to install its trusted root, then restart Tether.`
  )
}

// Inspect the presented chain even when trust fails. This isolated probe always
// rejects the handshake after Chromium verifies it, before sending HTTP data.
export async function inspectCertificate(
  connection: Connection
): Promise<ConnectionDetails['certificate']> {
  const url = new URL(connection.url)
  if (url.protocol !== 'https:') return
  const profile = session.fromPartition('inspect-' + randomUUID(), { cache: false })
  let result: ConnectionDetails['certificate']
  profile.setCertificateVerifyProc((request, callback) => {
    try {
      if (request.hostname !== url.hostname.replace(/^\[|\]$/g, '')) return
      const chain: NonNullable<ConnectionDetails['certificate']>['chain'] = []
      for (let cert = request.certificate; cert && chain.length < 16; cert = cert.issuerCert) {
        const fingerprint = new X509Certificate(cert.data).fingerprint256
        if (chain.some((item) => item.fingerprint === fingerprint)) break
        chain.push({
          subject: cert.subjectName,
          issuer: cert.issuerName,
          expires: cert.validExpiry * 1000,
          fingerprint
        })
      }
      result = { verification: request.verificationResult, chain }
    } finally {
      callback(-2)
    }
  })
  try {
    await profile
      .fetch(url.origin, {
        method: 'HEAD',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(10000)
      })
      .catch(() => {})
    return result
  } finally {
    profile.setCertificateVerifyProc(null)
    await profile.closeAllConnections()
  }
}

function validCertificate(certificate: X509Certificate, hostname: string): boolean {
  return (
    Date.parse(certificate.validFrom) <= Date.now() &&
    Date.now() <= Date.parse(certificate.validTo) &&
    !tls.checkServerIdentity(hostname, certificate.toLegacyObject())
  )
}

function configureTrust(
  profile: Session,
  connection: Connection,
  rejected?: (certificate: X509Certificate, error: number) => void
): void {
  const hostname = new URL(connection.url).hostname.replace(/^\[|\]$/g, '')
  const trusted = connection.trustedCertificate
    ? new X509Certificate(connection.trustedCertificate).fingerprint256
    : undefined
  profile.setCertificateVerifyProc((request, callback) => {
    if (request.hostname !== hostname) return callback(-3)
    const certificate = new X509Certificate(request.certificate.data)
    if (
      trusted === certificate.fingerprint256 &&
      [0, -202].includes(request.errorCode) &&
      validCertificate(certificate, hostname)
    )
      return callback(0)
    if (trusted || request.errorCode !== 0) {
      rejected?.(certificate, request.errorCode)
      return callback(trusted ? -207 : -3)
    }
    callback(-3)
  })
}

const configured = new WeakSet<Session>()

export function connectionSession(connection: Connection): Session {
  // Isolate candidate headers during validation as well as Chromium's cached trust decisions.
  const headers = Object.keys(connection.headers ?? {}).length
    ? JSON.stringify(connection.headers)
    : ''
  const suffix =
    connection.trustedCertificate || headers
      ? '-' +
        createHash('sha256')
          .update(connection.url + (connection.trustedCertificate ?? '') + headers)
          .digest('hex')
      : ''
  const profile = session.fromPath(
    join(app.getPath('userData'), 'profiles', connection.id + suffix)
  )
  if (!configured.has(profile)) {
    if (connection.trustedCertificate) configureTrust(profile, connection)
    configureAccessHeaders(profile, connection)
    configured.add(profile)
  }
  return profile
}

// Chromium already honors locally installed roots. Add them to the native
// WebUI transports only, leaving local services and explicit leaf pins alone.
let webuiRoots: ConnectionOptions | undefined
function webuiTrust(): ConnectionOptions {
  if (!webuiRoots) {
    const roots = new Set(tls.getCACertificates('default'))
    const original = roots.size
    for (const certificate of tls.getCACertificates('system')) roots.add(certificate)
    webuiRoots = roots.size === original ? {} : { ca: [...roots] }
  }
  return webuiRoots
}

export function connectionTLS(connection: Connection): ConnectionOptions {
  if (!connection.trustedCertificate) return webuiTrust()
  const trusted = new X509Certificate(connection.trustedCertificate).fingerprint256
  return {
    ca: connection.trustedCertificate,
    allowPartialTrustChain: true,
    checkServerIdentity: (hostname, certificate) =>
      tls.checkServerIdentity(hostname, certificate) ??
      (certificate.fingerprint256 === trusted
        ? undefined
        : new Error('WebUI certificate changed. Edit the connection to trust it again.'))
  }
}

export async function validateConnection(connection: Connection): Promise<Connection> {
  const candidate = { ...connection, url: normalizeURL(connection.url.trim()) }
  // A fresh verifier avoids cached certificate verdicts; cookies come from the connection.
  for (let attempt = 0; attempt < 2; attempt++) {
    const profile = session.fromPartition('validate-' + randomUUID(), { cache: false })
    let rejected: { certificate: X509Certificate; error: number } | undefined
    configureTrust(profile, candidate, (certificate, error) => {
      rejected = { certificate, error }
    })
    try {
      let login: string | undefined
      const validate = async (): Promise<void> => {
        await validateConnectionURL(candidate.url, async (url, options) => {
          const response = await fetchConnection(
            url,
            {
              ...options,
              headers: await accessHeaders(connectionSession(candidate), url, candidate)
            },
            profile
          )
          const location = response.headers.get('location')
          if (location && isAccessLogin(new URL(location, url).href, candidate.url))
            login = new URL(location, url).href
          return response
        })
      }
      try {
        await validate()
      } catch (error) {
        if (!login) throw error
        await signInToAccess(candidate, connectionSession(candidate), login)
        await validate()
      }
      return candidate
    } catch (error) {
      log.warn(
        '[connection] Chromium validation failed',
        new URL(candidate.url).host,
        rejected?.error ?? (error as NodeJS.ErrnoException)?.code ?? 'unknown'
      )
      if (!rejected) throw error
      const { certificate, error: verification } = rejected
      const hostname = new URL(candidate.url).hostname.replace(/^\[|\]$/g, '')
      if (attempt || ![0, -202].includes(verification) || !validCertificate(certificate, hostname))
        throw certificateError(new URL(candidate.url).host)
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: candidate.trustedCertificate
          ? 'WebUI certificate changed. Trust the new certificate?'
          : 'Trust this WebUI certificate?',
        detail: `${candidate.url}\n\nOnly continue if you recognize this server and have verified its certificate.\n\nSHA-256: ${certificate.fingerprint256}\nExpires: ${certificate.validTo}\n\nTrust applies only to this connection.`,
        buttons: ['Cancel', 'Trust Certificate'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      if (response !== 1) throw new Error('WebUI certificate was not trusted.')
      candidate.trustedCertificate = certificate.toString()
    } finally {
      await profile.closeAllConnections()
    }
  }
  throw new Error('WebUI certificate changed while connecting. Try again.')
}

// net.fetch rejects manual redirects; validation needs their status and location.
export function fetchConnection(
  url: string,
  { signal, headers }: RequestInit,
  profile: Session
): Promise<Response> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const request = net.request({ url, session: profile, redirect: 'manual', credentials: 'omit' })
    new Headers(headers).forEach((value, name) => request.setHeader(name, value))
    const abort = (): void => {
      reject(signal?.reason)
      request.abort()
    }
    signal?.addEventListener('abort', abort, { once: true })
    const cleanup = (): void => signal?.removeEventListener('abort', abort)
    request.once('error', cleanup)
    request.once('redirect', cleanup)
    request.once('response', cleanup)
    request.on('error', reject)
    request.on('redirect', (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }))
      request.abort()
    })
    request.on('response', (response) => {
      try {
        const body = response as unknown as Readable
        if (signal) addAbortSignal(signal, body)
        response.on('aborted', () => body.destroy(new Error('WebUI response was interrupted.')))
        resolve(
          new Response(
            [204, 205, 304].includes(response.statusCode)
              ? null
              : (Readable.toWeb(body) as ReadableStream),
            { status: response.statusCode }
          )
        )
      } catch (error) {
        reject(error)
        request.abort()
      }
    })
    request.end()
  })
}
