import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const vpnCtl = readFileSync(
  new URL("../src/runner/vpn-ctl.sh", import.meta.url),
  "utf8",
);
// The runtime class is split across partial files (Batch 16); assert over
// the whole class, wherever the network creation now lives.
const dockerRuntimeDir = new URL(
  "../backend/src/WebHarness.Runtime/",
  import.meta.url,
);
const dockerRuntime = readdirSync(dockerRuntimeDir)
  .filter((name) => name.startsWith("DockerWorkspaceRuntime"))
  .sort()
  .map((name) => readFileSync(join(dockerRuntimeDir.pathname, name), "utf8"))
  .join("\n");

function occurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

test("vpn sidecar drops IPv6 egress in both modes", () => {
  // One ip6tables policy drop for the firewall-only (off) mode and one for
  // the tunneled (on) mode; an ACCEPT default would bypass the IPv4
  // killswitch entirely on any IPv6-capable network.
  assert.equal(occurrences(vpnCtl, "ip6tables -P OUTPUT DROP"), 2);
});

test("vpn sidecar blocks Docker's embedded DNS resolver in both modes", () => {
  // 127.0.0.11 forwards queries to host upstreams from outside the
  // namespace, leaking queried names past the killswitch; the drop must be
  // installed before the blanket loopback accept in each mode.
  assert.equal(
    occurrences(vpnCtl, "-d 127.0.0.11 -p udp --dport 53 -j DROP"),
    2,
  );
  assert.equal(
    occurrences(vpnCtl, "-d 127.0.0.11 -p tcp --dport 53 -j DROP"),
    2,
  );
  const offBranch = vpnCtl.indexOf('if [ "$mode" = "off" ]');
  const loAccepts = [
    ...vpnCtl.matchAll(/iptables -A OUTPUT -o lo -j ACCEPT/g),
  ].map((match) => match.index);
  const dnsDrops = [...vpnCtl.matchAll(/-d 127\.0\.0\.11 -p udp/g)].map(
    (match) => match.index,
  );
  assert.equal(loAccepts.length, 2);
  assert.equal(dnsDrops.length, 2);
  const [firstLoAccept, secondLoAccept] = loAccepts;
  const [firstDnsDrop, secondDnsDrop] = dnsDrops;
  assert.ok(
    firstLoAccept !== undefined &&
      secondLoAccept !== undefined &&
      firstDnsDrop !== undefined &&
      secondDnsDrop !== undefined,
  );
  assert.ok(
    offBranch >= 0 && firstDnsDrop > offBranch && firstDnsDrop < firstLoAccept,
  );
  assert.ok(secondDnsDrop > firstLoAccept && secondDnsDrop < secondLoAccept);
});

test("container workspace networks are created without IPv6", () => {
  // Defense in depth alongside the sidecar's ip6tables drop: the managed
  // bridge must not gain IPv6 routes even if daemon defaults change.
  assert.match(
    dockerRuntime,
    /"network", "create", "--driver", "bridge", "--ipv6=false"/,
  );
});
