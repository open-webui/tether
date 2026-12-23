import type { ToolConnectionInfo, ToolConnectionInput } from './toolConnections'
import type { AppConfig, ConfigPatch, RuntimeState } from './config'
import type { ConnectionDetails, ConnectionInput, ConnectionState } from './connections'
import type { TerminalTarget, TerminalOutput } from './terminal'
import type { UpdateState } from './updater'
import type { ProviderConnectionInfo, ProviderConnectionInput } from './providerConnections'

export interface AppInfo {
  deviceName: string
  homeDirectory: string
  name: string
  version: string
  platform: NodeJS.Platform
}

export interface TooltipInfo {
  text: string
  x: number
  y: number
  width: number
  height: number
}

export interface TetherAPI {
  openSpotlight: () => Promise<void>
  onShowConnection: (callback: () => void) => () => void
  setTooltip: (tooltip: TooltipInfo | null) => Promise<void>
  onWindowVisibility: (callback: (visible: boolean) => void) => () => void
  setTerminalHeight: (height: number) => Promise<void>
  connectTerminal: (
    target: TerminalTarget,
    output: (message: TerminalOutput, consumed: () => void) => void
  ) => number
  disconnectTerminal: (id: number) => void
  writeTerminal: (id: number, data: string) => void
  resizeTerminal: (id: number, cols: number, rows: number) => void
  setSettingsOpen: (open: boolean) => Promise<void>
  getConfig: () => Promise<AppConfig>
  selectDirectory: () => Promise<string | null>
  onConfigChanged: (callback: (config: AppConfig) => void) => () => void
  getLaunchAtLogin: () => Promise<boolean>
  setLaunchAtLogin: (enabled: boolean) => Promise<boolean>
  setConfig: (config: ConfigPatch) => Promise<void>
  setRuntimeDirectory: (reset: boolean) => Promise<void>
  getRuntimeState: () => Promise<RuntimeState>
  installPackage: () => Promise<void>
  cancelInstall: () => Promise<void>
  copyDiagnostics: () => Promise<void>
  uninstallPackage: () => Promise<void>
  restartTerminal: () => Promise<void>
  copyTerminalCredentials: () => Promise<void>
  onRuntimeState: (callback: (state: RuntimeState) => void) => () => void
  listConnections: () => Promise<ConnectionState>
  addConnection: (
    input: ConnectionInput & { installTerminal?: boolean }
  ) => Promise<ConnectionState>
  updateConnection: (id: string, input: ConnectionInput) => Promise<ConnectionState>
  getConnectionDetails: (id: string) => Promise<ConnectionDetails>
  getConnectionHeaders: (id: string) => Promise<Record<string, string>>
  selectConnection: (id: string | null) => Promise<void>
  goBack: () => Promise<void>
  reloadConnection: () => Promise<void>
  removeConnection: (id: string) => Promise<void>
  onConnectionState: (callback: (state: ConnectionState) => void) => () => void
  listProviderConnections: () => Promise<ProviderConnectionInfo[]>
  saveProviderConnection: (
    id: string | null,
    input: ProviderConnectionInput
  ) => Promise<ProviderConnectionInfo[]>
  removeProviderConnection: (id: string) => Promise<ProviderConnectionInfo[]>
  listToolConnections: () => Promise<ToolConnectionInfo[]>
  saveToolConnection: (
    id: string | null,
    input: ToolConnectionInput
  ) => Promise<ToolConnectionInfo[]>
  removeToolConnection: (id: string) => Promise<ToolConnectionInfo[]>
  resetApp: () => Promise<void>
  getAppInfo: () => Promise<AppInfo>
  getUpdateState: () => Promise<UpdateState>
  checkForUpdates: () => Promise<void>
  downloadUpdate: () => Promise<void>
  installUpdate: () => Promise<void>
  onUpdateState: (callback: (state: UpdateState) => void) => () => void
}
