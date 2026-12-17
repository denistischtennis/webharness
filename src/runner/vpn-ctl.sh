#!/bin/sh
# VPN sidecar entrypoint. Runs OpenVPN in the foreground as this container's
# workload and enforces a killswitch: every egress from this network namespace
# must use the tunnel except the veth-pinned VPN endpoints, external DNS and
# the model gateway (plus lo and established replies). The attached workspace
# shares this namespace and, lacking NET_ADMIN, cannot bypass the rules.
# With WH_VPN_MODE=off (no profile attached) the same killswitch idles without
# a tunnel and only permits the model control plane and configured LANs.
#
# Files (copied in by the runtime before start):
#   /etc/wh-vpn/config.ovpn  OpenVPN client config (any provider)
#   /etc/wh-vpn/auth.txt     two-line user/password file for auth-user-pass
# Env:
#   WH_VPN_PIN          comma-separated IPv4 addresses kept reachable (model gateway)
#   WH_VPN_DNS          optional provider DNS IPv4 address resolved through the tunnel
#   WH_VPN_MODE         on (default) | off
#   WH_VPN_LAN_SUBNETS  optional comma-separated CIDRs allowed in both modes
set -eu

conf=/etc/wh-vpn/config.ovpn
auth=/etc/wh-vpn/auth.txt
mode="${WH_VPN_MODE:-on}"
lan="${WH_VPN_LAN_SUBNETS-}"

die() {
  echo "vpn-ctl: $1" >&2
  exit 1
}

allow_dst() {
  dst="$1"
  proto="${2:-}"
  if [ -n "$proto" ]; then
    iptables -C OUTPUT -d "$dst" -p "$proto" -j ACCEPT 2>/dev/null || \
      iptables -A OUTPUT -d "$dst" -p "$proto" -j ACCEPT 2>/dev/null || true
  else
    iptables -C OUTPUT -d "$dst" -j ACCEPT 2>/dev/null || \
      iptables -A OUTPUT -d "$dst" -j ACCEPT 2>/dev/null || true
  fi
}

pin_veth() {
  dest="$1"
  gw="$2"
  dev="$3"
  ip route replace "$dest" via "$gw" dev "$dev" 2>/dev/null || true
}

# Pins are addresses, not hostnames: the runtime resolves the model gateway
# before the killswitch exists.
allow_pin() {
  for pin in $(echo "${WH_VPN_PIN:-}" | tr ',' ' '); do
    [ -n "$pin" ] || continue
    pin_veth "$pin/32" "$1" "$2"
    allow_dst "$pin"
  done
}

if [ "$mode" = "off" ]; then
  # No tunnel attached yet: keep loopback, inbound replies and the configured
  # LAN alive, drop everything else so the workspace cannot reach the internet.
  # Docker's embedded resolver (127.0.0.11) forwards queries to the host's
  # upstream resolvers from outside this namespace, which would leak queried
  # names in cleartext past the killswitch; block it (the model gateway is
  # reached by its pinned address, never by name).
  iptables -A OUTPUT -d 127.0.0.11 -p udp --dport 53 -j DROP 2>/dev/null || true
  iptables -A OUTPUT -d 127.0.0.11 -p tcp --dport 53 -j DROP 2>/dev/null || true
  ip6tables -P OUTPUT DROP 2>/dev/null || true
  iptables -A OUTPUT -o lo -j ACCEPT 2>/dev/null || true
  iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || true
  for net in $(echo "$lan" | tr ',' ' '); do
    [ -n "$net" ] || continue
    allow_dst "$net"
  done
  set -- $(ip route show default | awk '$1 == "default" { print $3 " " $5; exit }')
  if [ -n "${1:-}" ] && [ -n "${2:-}" ]; then
    allow_pin "$1" "$2"
  fi
  iptables -P OUTPUT DROP
  exec sleep infinity
fi

[ -f "$conf" ] || die "missing $conf"
[ -f "$auth" ] || die "missing $auth"
[ -c /dev/net/tun ] || die "missing /dev/net/tun"
command -v openvpn >/dev/null 2>&1 || die "openvpn not installed"
command -v iptables >/dev/null 2>&1 || die "iptables not installed"

# capture the veth gateway before openvpn changes the routing table
gw=""
dev=""
set -- $(ip route show default | awk '$1 == "default" { print $3 " " $5; exit }')
gw="${1:-}"
dev="${2:-}"
[ -n "$gw" ] && [ -n "$dev" ] || die "no default route to anchor the tunnel"

# firewall-first: install accepts, then drop everything else BEFORE dialing,
# so there is no window where traffic could leave unencrypted. The embedded
# Docker resolver is blocked for the same reason as in off mode: it would
# forward queries outside the tunnel via the host's upstream resolvers.
iptables -A OUTPUT -d 127.0.0.11 -p udp --dport 53 -j DROP 2>/dev/null || true
iptables -A OUTPUT -d 127.0.0.11 -p tcp --dport 53 -j DROP 2>/dev/null || true
ip6tables -P OUTPUT DROP 2>/dev/null || true
iptables -A OUTPUT -o lo -j ACCEPT 2>/dev/null || true
iptables -A OUTPUT -o tun0 -j ACCEPT 2>/dev/null || true
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || true
for host in $(awk '$1 == "remote" { print $2 }' "$conf"); do
  for ip in $(getent ahostsv4 "$host" | awk '{ print $1 }'); do
    pin_veth "$ip/32" "$gw" "$dev"
    allow_dst "$ip"
  done
done

# keep configured LANs reachable via the veth: the provider's supernet routes
# (0.0.0.0/1 + 128.0.0.0/1 via tun0) would otherwise capture replies to LAN
# clients and to the host's own address, breaking published-port connections
for net in $(echo "$lan" | tr ',' ' '); do
  [ -n "$net" ] || continue
  pin_veth "$net" "$gw" "$dev"
  allow_dst "$net"
done
for ns in $(awk '$1 == "nameserver" { print $2 }' /etc/resolv.conf); do
  case "$ns" in 127.*) continue ;; esac
  pin_veth "$ns/32" "$gw" "$dev"
  allow_dst "$ns" udp
done
case "${WH_VPN_DNS:-}" in
  "") ;;
  *[!0-9.]*) ;;
  *)
    # Provider DNS belongs to the tunnel, not the veth: allow its address but
    # let OpenVPN's routes decide whether the query can leave tun0.
    allow_dst "$WH_VPN_DNS" udp
    allow_dst "$WH_VPN_DNS" tcp
    ;;
esac
allow_pin "$gw" "$dev"
iptables -P OUTPUT DROP

# foreground loop: openvpn exits (auth loss, SIGTERM to child) restart it;
# the container itself stays the tunnel authority for the shared namespace
while :; do
  openvpn --config "$conf" --log /var/log/wh-vpn.log || true
  sleep 3
done
