import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function createTerminalEndpoint({
  ipc,
  http,
  host,
  sandbox = false
}: {
  ipc: boolean
  http: boolean
  host: string
  sandbox?: boolean
}): Promise<{
  socketPath: string | undefined
  port: number | undefined
  cleanup(): Promise<void>
}> {
  if (sandbox && (!ipc || http))
    throw new Error('Sandboxed terminals require IPC with HTTP disabled.')
  // Keep the Unix socket name short enough for macOS's 104-byte limit.
  const directory =
    !ipc || process.platform === 'win32'
      ? undefined
      : await realpath(await mkdtemp(join(tmpdir(), 'tt-')))
  const socketPath = !ipc
    ? undefined
    : directory
      ? join(directory, 'api')
      : '\\\\.\\pipe\\' + (sandbox ? 'LOCAL\\' : '') + 'tether-' + randomUUID()
  const cleanup = (): Promise<void> =>
    directory ? rm(directory, { recursive: true, force: true }) : Promise.resolve()
  try {
    const port = http
      ? await new Promise<number>((resolve, reject) => {
          const server = createServer()
          server.once('error', reject)
          server.listen(0, host, () => {
            const address = server.address()
            if (!address || typeof address === 'string') {
              server.close()
              reject(new Error('No local port available'))
              return
            }
            server.close((error) => (error ? reject(error) : resolve(address.port)))
          })
        })
      : undefined
    return { socketPath, port, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export function readTerminalJSON(
  destination: { url: string; socketPath?: string },
  path: string,
  key: string,
  signal: AbortSignal
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(
      new URL(path, destination.url),
      {
        socketPath: destination.socketPath,
        headers: { Authorization: 'Bearer ' + key },
        signal,
        agent: false
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('error', reject)
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 1024 * 1024) res.destroy(new Error('Terminal response too large'))
          else chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw new Error('Terminal is not ready')
            resolve(JSON.parse(Buffer.concat(chunks).toString()))
          } catch (error) {
            reject(error)
          }
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

// MXC exposes the host executor's PID. Query the actual container token inside
// isolated Python before Open Terminal starts, using the per-launch pipe as a tag.
export const windowsTerminalBootstrap = String.raw`
import ctypes as c, runpy, sys
kernel = c.WinDLL('kernel32', use_last_error=True)
path = c.create_unicode_buffer(512)
session = c.c_ulong()
if not kernel.GetAppContainerNamedObjectPath(None, None, len(path), path, c.byref(c.c_ulong())):
    raise c.WinError(c.get_last_error())
if not kernel.ProcessIdToSessionId(kernel.GetCurrentProcessId(), c.byref(session)):
    raise c.WinError(c.get_last_error())
sid = path.value.rstrip('\\').split('\\')[-1]
pipe = sys.argv[sys.argv.index('--ipc') + 1].split('\\')[-1]
print(f'TETHER_IPC:{pipe}:{session.value}:{sid}:END', flush=True)
runpy.run_module('open_terminal', run_name='__main__', alter_sys=True)
`

// Never enumerate host pipes or send credentials to the unqualified LOCAL name.
export function windowsTerminalPipe(local: string, output: string): string | undefined {
  const prefix = '\\\\.\\pipe\\LOCAL\\'
  if (!local.startsWith(prefix)) return
  const leaf = local.slice(prefix.length)
  if (!/^tether-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(leaf)) return
  const marker = 'TETHER_IPC:' + leaf + ':'
  const start = output.indexOf(marker)
  if (start < 0) return
  const match = /^(\d{1,10}):(S-1-15-2(?:-\d{1,10}){7}):END/.exec(
    output.slice(start + marker.length)
  )
  if (!match) return
  return (
    '\\\\.\\pipe\\Sessions\\' + match[1] + '\\AppContainerNamedObjects\\' + match[2] + '\\' + leaf
  )
}
