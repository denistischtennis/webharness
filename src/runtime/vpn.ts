/**
 * The sandbox image has no resolvconf hooks; strip hooks that are not present.
 * Sandbox networking also forwards TCP only, so UDP profiles fall back to TCP
 * on 443 before their original ports. Container networking keeps the profile's
 * transport and therefore does not rewrite its remotes.
 */
export function runtimeVpnConfig(
  config: string,
  authFile?: string,
  options: { tcpFallback?: boolean } = {},
): string {
  const lines = config
    .split("\n")
    .filter((line) => !/^\s*(up|down)\s/i.test(line))
    .map((line) =>
      authFile !== undefined && /^\s*auth-user-pass\s*$/i.test(line)
        ? `auth-user-pass ${authFile}`
        : line,
    );
  if (
    options.tcpFallback === false ||
    !lines.some((line) => /^\s*proto\s+udp(?:4|6)?\s*$/i.test(line))
  )
    return lines.join("\n");

  const hosts: string[] = [];
  const tcp443 = new Set<string>();
  for (const line of lines) {
    const match = /^\s*remote\s+([^\s#]+)(?:\s+(\d+))?/i.exec(line);
    if (match?.[1] === undefined) continue;
    if (!hosts.includes(match[1])) hosts.push(match[1]);
    if (match[2] === "443") tcp443.add(match[1]);
  }
  const additions = hosts
    .filter((host) => !tcp443.has(host))
    .map((host) => `remote ${host} 443`);
  const output: string[] = [];
  let inserted = false;
  for (const line of lines) {
    if (/^\s*remote-random\s*$/i.test(line)) continue;
    if (/^\s*proto\s+udp(?:4|6)?\s*$/i.test(line)) {
      output.push("proto tcp");
      continue;
    }
    if (!inserted && /^\s*remote\s+/i.test(line)) {
      output.push(...additions);
      inserted = true;
    }
    output.push(line);
  }
  if (!inserted && additions.length > 0) output.push(...additions);
  return output.join("\n");
}

/** OpenVPN wants one credential per line; the UI stores newline-separated
 * credentials, and the colon form is accepted for legacy profiles. */
export function vpnAuthFile(auth: string): string {
  const normalized = auth.replace(/\r\n/g, "\n");
  const newline = normalized.indexOf("\n");
  if (newline >= 0) {
    const username = normalized.slice(0, newline).trim();
    const password = normalized.slice(newline + 1).replace(/\n+$/, "");
    return `${username}\n${password}\n`;
  }
  const trimmed = normalized.trim();
  const separator = trimmed.indexOf(":");
  if (separator > 0)
    return `${trimmed.slice(0, separator)}\n${trimmed.slice(separator + 1)}\n`;
  return `${trimmed}\n`;
}
