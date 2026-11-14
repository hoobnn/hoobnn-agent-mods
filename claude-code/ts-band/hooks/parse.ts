import type { Link, Node } from '../types'

type Peer = {
  HostName?: string
  DNSName?: string
  Online?: boolean
  CurAddr?: string
  PeerRelay?: string
  Relay?: string
}

/**
 * The name `tailscale status` shows: the MagicDNS name's first label in this
 * tailnet, the whole name for a node shared in from another. HostName is what the
 * device reports (an iOS app may report its own), and two nodes can share one.
 */
function displayName(peer: Peer, suffix: string): string {
  const dns = (peer.DNSName ?? '').replace(/\.$/, '')
  if (!dns) return peer.HostName ?? '?'
  const own = suffix.replace(/\.$/, '')
  if (own && dns.endsWith(`.${own}`)) return dns.slice(0, -own.length - 1)
  return own ? dns : dns.split('.')[0] ?? dns
}

export function parseStatus(json: string): Node[] {
  const status = JSON.parse(json) as { Peer?: Record<string, Peer>; MagicDNSSuffix?: string }
  const suffix = status.MagicDNSSuffix ?? ''
  const nodes = Object.entries(status.Peer ?? {}).map(([id, peer]) => {
    const isOnline = peer.Online === true
    let link: Link = 'offline'
    let via = ''
    if (isOnline && peer.CurAddr) {
      link = 'direct'
    } else if (isOnline && peer.PeerRelay) {
      link = 'peer-relay'
    } else if (isOnline) {
      link = 'derp'
      via = peer.Relay ?? ''
    }

    return { id, name: displayName(peer, suffix), host: peer.HostName ?? '', isOnline, link, via }
  })

  return nodes.sort((a, b) => a.name.localeCompare(b.name))
}

export type NodePick = { host: string; label: string }

/** The `nodes` option ("nas=家里, dev-box"): hosts to show, in order, each with its label. */
export function parseNodeSpec(spec: string): NodePick[] {
  return spec
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => {
      const [host = '', label = ''] = item.split('=').map(s => s.trim())
      return { host: host.toLowerCase(), label: label || host }
    })
}

/**
 * The nodes picked, in the picks' order and renamed; no picks keeps every node.
 * A pick matches the name `tailscale status` shows, else the HostName, case-insensitively.
 */
export function selectNodes(nodes: Node[], picks: readonly NodePick[]): Node[] {
  if (picks.length === 0) {
    return nodes
  }
  return picks.flatMap(({ host, label }) => {
    const node = nodes.find(n => n.name.toLowerCase() === host) ?? nodes.find(n => n.host.toLowerCase() === host)
    return node ? [{ ...node, name: label }] : []
  })
}
