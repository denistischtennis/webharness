#!/bin/sh
# Bring OpenVPN up or down inside a workspace container with a killswitch:
# while the tunnel is active, every non-tunnel egress is blocked except the
# VPN endpoints, DNS servers and the WH_VPN_PIN address (model gateway), so
# nothing can leak to the public network without the tunnel.
#
# Inputs (written by the runtime before calling `start`):
#   /etc/wh-vpn/config.ovpn  OpenVPN client config (any provider)
#   /etc/wh-vpn/auth.txt     two-line user/password file for auth-user-pass
#   WH_VPN_PIN               optional IPv4 that must stay reachable via veth
set -eu

action="${1:-}"
conf=/etc/wh-vpn/config.ovpn
auth=/etc/wh-vpn/auth.txt
pidfile=/run/wh-vpn.pid

die() {
  echo "vpn-ctl: $1" >&2
  exit 1
}

tun_up() {
  ip -o link show 2>/dev/null | grep -qE '^[0-9]+: (tun|tap)[0-9]*(:|@)'
}

allow_dst() {
  # idempotent single-destination accept in OUTPUT
  dst="$1"
  proto="${2:-}"
  if [ -n "$proto" ]; then
    iptables -C OUTPUT -d "$dst" -p "$proto" -j ACCEPT 2>/dev/null ||
      iptables -A OUTPUT -d "$dst" -p "$proto" -j ACCEPT
  else
    iptables -C OUTPUT -d "$dst" -j ACCEPT 2>/dev/null ||
      iptables -A OUTPUT -d "$dst" -j ACCEPT
  fi
}

pin_veth() {
  dest="$1"
  gw="$2"
  dev="$3"
  ip route replace "$dest" via "$gw" dev "$dev" 2>/dev/null || true
}

case "$action" in
start)
  [ -f "$conf" ] || die "missing $conf"
  [ -f "$auth" ] || die "missing $auth"
  [ -c /dev/net/tun ] || die "missing /dev/net/tun"
  command -v openvpn >/dev/null 2>&1 || die "openvpn not installed"
  command -v iptables >/dev/null 2>&1 || die "iptables not installed"

  # normalize a bare `auth-user-pass` to point at the auth file
  tmp="$(mktemp)"
  sed 's#^[[:space:]]*auth-user-pass[[:space:]]*$#auth-user-pass '"$auth"'#' \
    "$conf" >"$tmp"
  cat "$tmp" >"$conf"
  rm -f "$tmp"

  # capture the pre-VPN veth gateway before openvpn changes the routing table
  gw=""
  dev=""
  set -- $(ip route show default | awk '$1 == "default" { print $3 " " $5; exit }')
  gw="${1:-}"
  dev="${2:-}"
  [ -n "$gw" ] && [ -n "$dev" ] || die "no default route to anchor the tunnel"

  # VPN endpoints stay reachable through the veth (needed to build and rebuild
  # the tunnel); everything else gets covered by the DROP policy below
  for host in $(awk '$1 == "remote" { print $2 }' "$conf"); do
    for ip in $(getent ahostsv4 "$host" | awk '{ print $1 }'); do
      pin_veth "$ip/32" "$gw" "$dev"
      allow_dst "$ip"
    done
  done
  # external DNS servers likewise; loopback ones (Docker's 127.0.0.11) are
  # served inside the netns via lo and must not get a unicast route
  for ns in $(awk '$1 == "nameserver" { print $2 }' /etc/resolv.conf); do
    case "$ns" in 127.*) continue ;; esac
    pin_veth "$ns/32" "$gw" "$dev"
    allow_dst "$ns" udp
  done
  # operator pin (model gateway) so harness traffic never depends on the tunnel
  if [ -n "${WH_VPN_PIN:-}" ]; then
    pin_veth "$WH_VPN_PIN/32" "$gw" "$dev"
    allow_dst "$WH_VPN_PIN"
  fi

  # baseline accepts, then the killswitch policy while the tunnel dials
  iptables -C OUTPUT -o lo -j ACCEPT 2>/dev/null || iptables -A OUTPUT -o lo -j ACCEPT
  iptables -C OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null ||
    iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  iptables -C OUTPUT -o tun0 -j ACCEPT 2>/dev/null || iptables -A OUTPUT -o tun0 -j ACCEPT
  iptables -P OUTPUT DROP

  if [ -e "$pidfile" ] && kill -0 "$(cat "$pidfile" 2>/dev/null || echo x)" 2>/dev/null; then
    : # already running
  else
    openvpn --config "$conf" --daemon --writepid "$pidfile" \
      --log /var/log/wh-vpn.log || die "openvpn failed to start"
  fi

  # wait for the tunnel interface before declaring success (60s budget)
  i=0
  until tun_up; do
    i=$((i + 1))
    [ "$i" -gt 120 ] && die "tunnel interface did not appear within 60s"
    sleep 0.5
  done
  ;;
stop)
  if [ -e "$pidfile" ]; then
    kill "$(cat "$pidfile" 2>/dev/null || echo x)" 2>/dev/null || true
    rm -f "$pidfile"
    i=0
    while tun_up; do
      i=$((i + 1))
      [ "$i" -gt 40 ] && break
      sleep 0.25
    done
  fi
  iptables -F OUTPUT 2>/dev/null || true
  iptables -P OUTPUT ACCEPT 2>/dev/null || true
  ;;
*)
  die "usage: vpn-ctl start|stop"
  ;;
esac
