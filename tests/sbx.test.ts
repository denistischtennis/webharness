import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseSbxConfig,
  toolArchiveStamp,
  vpnEndpoints,
} from "../src/runtime/sbx.ts";
import { runtimeVpnConfig, vpnAuthFile } from "../src/runtime/vpn.ts";

test("parses sandbox runtime defaults", () => {
  const config = parseSbxConfig({
    WH_RUNTIME_SOCKET: "/tmp/wh-runtime.sock",
  });
  assert.equal(config.sbxBin, "sbx");
  assert.equal(config.template, "workspace-harness-sbx:local");
  assert.equal(config.defaultBundle, "/opt/workspace-harness/defaults/v2");
  assert.equal(config.cpus, 0);
  assert.equal(config.memory, "8g");
  assert.equal(config.vpnDns, "10.98.0.1");
  assert.equal(config.idleStopMs, 30 * 60_000);
  assert.equal(config.modelGatewayUrl, undefined);
  assert.equal(config.modelGatewaySecret, undefined);
});

test("parses the workspace bundle location", () => {
  const config = parseSbxConfig({
    WH_RUNTIME_SOCKET: "/tmp/wh-runtime.sock",
    WH_DEFAULT_BUNDLE: "/opt/workspace-harness/defaults/v3",
  });
  assert.equal(config.defaultBundle, "/opt/workspace-harness/defaults/v3");
});

test("parses the model gateway environment as a pair", () => {
  const config = parseSbxConfig({
    WH_RUNTIME_SOCKET: "/tmp/wh-runtime.sock",
    WH_MODEL_GATEWAY_URL: "http://127.0.0.1:4320",
    WH_GATEWAY_SECRET: "gateway-secret",
  });
  assert.equal(config.modelGatewayUrl, "http://127.0.0.1:4320");
  assert.equal(config.modelGatewaySecret, "gateway-secret");
  assert.throws(
    () =>
      parseSbxConfig({
        WH_RUNTIME_SOCKET: "/tmp/wh-runtime.sock",
        WH_MODEL_GATEWAY_URL: "http://127.0.0.1:4320",
      }),
    /configured together/,
  );
  assert.throws(
    () =>
      parseSbxConfig({
        WH_RUNTIME_SOCKET: "/tmp/wh-runtime.sock",
        WH_GATEWAY_SECRET: "gateway-secret",
      }),
    /configured together/,
  );
  assert.throws(
    () =>
      parseSbxConfig({
        WH_RUNTIME_SOCKET: "/tmp/wh-runtime.sock",
        WH_MODEL_GATEWAY_URL: "not a url",
        WH_GATEWAY_SECRET: "gateway-secret",
      }),
    /absolute URL/,
  );
});

test("rejects malformed sandbox runtime settings", () => {
  assert.throws(
    () => parseSbxConfig({ WH_RUNTIME_SOCKET: "relative.sock" }),
    /absolute path/,
  );
  assert.throws(
    () =>
      parseSbxConfig({
        WH_RUNTIME_SOCKET: "/tmp/wh.sock",
        WH_SBX_MEMORY: "8gb",
      }),
    /binary units/,
  );
  assert.throws(
    () =>
      parseSbxConfig({
        WH_RUNTIME_SOCKET: "/tmp/wh.sock",
        WH_SBX_CPUS: "-1",
      }),
    /non-negative integer/,
  );
  assert.throws(
    () =>
      parseSbxConfig({
        WH_RUNTIME_SOCKET: "/tmp/wh.sock",
        WH_SBX_VPN_DNS: "dns.example.test",
      }),
    /IP address/,
  );
});

test("extracts every OpenVPN remote endpoint", () => {
  assert.deepEqual(
    vpnEndpoints(
      [
        "client",
        "remote-random",
        "remote vpn.example.test 1194",
        "remote backup.example.test 443 tcp",
        "remote vpn.example.test 1194",
      ].join("\n"),
    ),
    ["vpn.example.test", "backup.example.test"],
  );
  assert.deepEqual(vpnEndpoints("client\ndev tun\n"), []);
});

test("tool archive stamps change when mtimes differ", () => {
  const first = [
    { name: "tools.tar", size: 4096n, mtimeNs: 1_700_000_000_000_000_000n },
    { name: "skills.tar", size: 2048n, mtimeNs: 1_700_000_000_000_000_001n },
  ];
  const reordered = [...first].reverse();
  const edited = first.map((file, index) =>
    index === 0 ? { ...file, mtimeNs: file.mtimeNs + 1n } : file,
  );
  assert.equal(toolArchiveStamp(first), toolArchiveStamp(reordered));
  assert.notEqual(toolArchiveStamp(first), toolArchiveStamp(edited));
});

test("adapts provider VPN profiles to the sandbox runtime", () => {
  assert.equal(
    runtimeVpnConfig(
      [
        "client",
        "auth-user-pass",
        "up /etc/openvpn/update-resolv-conf",
        "down /etc/openvpn/update-resolv-conf",
      ].join("\n"),
      "/home/node/vpn/auth",
    ),
    "client\nauth-user-pass /home/node/vpn/auth",
  );
  assert.equal(
    runtimeVpnConfig(
      [
        "client",
        "proto udp",
        "remote vpn.example.test 1194",
        "remote backup.example.test 443 tcp",
        "remote-random",
        "remote-cert-tls server",
      ].join("\n"),
    ),
    [
      "client",
      "proto tcp",
      "remote vpn.example.test 443",
      "remote vpn.example.test 1194",
      "remote backup.example.test 443 tcp",
      "remote-cert-tls server",
    ].join("\n"),
  );
});

test("preserves the transport for container VPN profiles", () => {
  assert.equal(
    runtimeVpnConfig(
      [
        "client",
        "auth-user-pass",
        "proto udp",
        "remote vpn.example.test 1194",
        "remote-random",
        "up /etc/openvpn/update-resolv-conf",
      ].join("\n"),
      "/etc/wh-vpn/auth.txt",
      { tcpFallback: false },
    ),
    [
      "client",
      "auth-user-pass /etc/wh-vpn/auth.txt",
      "proto udp",
      "remote vpn.example.test 1194",
      "remote-random",
    ].join("\n"),
  );
});

test("normalizes VPN credentials to the two-line format", () => {
  assert.equal(vpnAuthFile("user:secret"), "user\nsecret\n");
  assert.equal(vpnAuthFile("user\nsecret"), "user\nsecret\n");
  assert.equal(vpnAuthFile("user\n"), "user\n\n");
});
