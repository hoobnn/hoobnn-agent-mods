export type Link = 'direct' | 'peer-relay' | 'derp' | 'offline'

/**
 * `id`: the peer's key in the status, stable and unique. `name`: as `tailscale status`
 * shows it (the MagicDNS name). `host`: the HostName the device reports, not unique.
 */
export type Node = { id: string; name: string; host: string; isOnline: boolean; link: Link; via: string }

export type Snapshot = { nodes: Node[]; checkedAt: number; error: string | null }

declare module 'claude-code' {
  interface PluginState {
    'ts-band': { snapshot: Snapshot | null; isHidden: boolean | null; isPicking: boolean }
  }
}
