import assert from "node:assert/strict";
import { test } from "node:test";
import {
  inviteResult,
  portalState,
  publicVpn,
  publicWorkspace,
  vpnsResponse,
  workspaceProvisioning,
} from "../src/shared/portal.ts";
import { createPortalRuntime } from "./fixtures/portal-runtime.ts";

const password = "correct-horse-battery";

test("VPN profiles support creation, assignment, toggling, and removal", {
  timeout: 20_000,
}, async (t) => {
  const runtime = await createPortalRuntime();
  t.after(runtime.close);
  const call = (path: string, cookie?: string, body?: object) =>
    fetch(`${runtime.url}/api/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body === undefined
          ? {}
          : { origin: runtime.url, "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function credentials(path: string, body: object): Promise<string> {
    const response = await call(path, undefined, body);
    assert.equal(response.status, 204);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    return cookie;
  }
  async function waitForProvisioning(id: string, cookie: string) {
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const response = await call(`workspaces/${id}/provisioning`, cookie);
      assert.equal(response.status, 200);
      const provisioning = workspaceProvisioning.parse(await response.json());
      if (provisioning.state === "ready") return;
      if (provisioning.state === "failed")
        throw new Error(provisioning.error ?? "Provisioning failed.");
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      await promise;
    }
    throw new Error("Workspace provisioning timed out.");
  }

  assert.equal((await call("vpns")).status, 401);
  const admin = await credentials("invitations/redeem", {
    code: runtime.invitation,
    password,
  });
  assert.deepEqual(
    vpnsResponse.parse(await (await call("vpns", admin)).json()),
    { vpns: [] },
  );
  assert.equal(
    (await call("vpns", admin, { name: "blank", config: "", auth: "" })).status,
    400,
  );

  const created = await call("workspaces", admin, {
    name: "vpn-host",
    harness: "omp",
  });
  assert.equal(created.status, 202);
  const workspace = publicWorkspace.parse(await created.json());
  await waitForProvisioning(workspace.id, admin);
  assert.equal(workspace.vpnEnabled, true);
  assert.equal(workspace.vpnId, null);
  assert.equal(
    (
      await call(`workspaces/${workspace.id}/vpn`, admin, {
        vpnId: null,
        enabled: false,
      })
    ).status,
    204,
  );
  const guarded = portalState.parse(await (await call("portal", admin)).json());
  assert.ok(guarded.mode === "accounts");
  // The kill switch is independent of a profile and can be turned off.
  assert.equal(
    guarded.workspaces.find(({ id }) => id === workspace.id)?.vpnEnabled,
    false,
  );
  assert.equal(
    (
      await call(`workspaces/${workspace.id}/vpn`, admin, {
        vpnId: null,
        enabled: true,
      })
    ).status,
    204,
  );

  const response = await call("vpns", admin, {
    name: "edge",
    config: "client\nremote se.example.net 443 udp\n",
    auth: "user1\nsecret",
  });
  assert.equal(response.status, 201);
  const vpn = publicVpn.parse(await response.json());
  assert.equal(vpn.gateway, "se.example.net");
  assert.equal(vpn.username, "user1");
  assert.deepEqual(vpn.workspaces, []);

  assert.equal(
    (
      await call(`vpns/${vpn.id}/update`, admin, {
        name: "edge",
        config: "client\nremote ch.example.net 443 udp\n",
        auth: "user1\nsecret",
      })
    ).status,
    204,
  );
  const renamed = vpnsResponse.parse(await (await call("vpns", admin)).json());
  assert.equal(
    renamed.vpns[0]?.config,
    "client\nremote ch.example.net 443 udp\n",
  );

  assert.equal(
    (
      await call(`vpns/${vpn.id}/workspaces`, admin, {
        workspaceId: workspace.id,
      })
    ).status,
    204,
  );
  assert.ok(
    runtime.forwarded.some(
      (entry) =>
        entry.startsWith(`registration:{"id":"${workspace.id}"`) &&
        entry.includes('"vpnEnabled":true') &&
        entry.includes("ch.example.net"),
    ),
  );
  const membership = vpnsResponse.parse(
    await (await call("vpns", admin)).json(),
  );
  assert.deepEqual(membership.vpns[0]?.workspaces, [
    { id: workspace.id, name: "vpn-host", enabled: true },
  ]);

  assert.equal(
    (
      await call(`workspaces/${workspace.id}/vpn`, admin, {
        vpnId: vpn.id,
        enabled: false,
      })
    ).status,
    204,
  );
  const disabled = vpnsResponse.parse(await (await call("vpns", admin)).json());
  assert.deepEqual(disabled.vpns[0]?.workspaces, [
    { id: workspace.id, name: "vpn-host", enabled: false },
  ]);
  const state = portalState.parse(await (await call("portal", admin)).json());
  assert.ok(state.mode === "accounts");
  assert.equal(
    state.workspaces.find(({ id }) => id === workspace.id)?.vpnEnabled,
    false,
  );
  assert.equal(
    (
      await call(`workspaces/${workspace.id}/vpn`, admin, {
        vpnId: vpn.id,
        enabled: true,
      })
    ).status,
    204,
  );

  assert.equal((await call(`vpns/${vpn.id}/remove`, admin, {})).status, 409);

  const memberInvite = await call("admin/invites", admin, {
    username: "member",
  });
  assert.equal(memberInvite.status, 201);
  const member = await credentials("invitations/redeem", {
    code: inviteResult.parse(await memberInvite.json()).code,
    password,
  });
  assert.deepEqual(
    vpnsResponse.parse(await (await call("vpns", member)).json()),
    { vpns: [] },
  );
  assert.equal(
    (
      await call(`vpns/${vpn.id}/update`, member, {
        name: "theft",
        config: "client\n",
        auth: "",
      })
    ).status,
    404,
  );
  assert.equal((await call(`vpns/${vpn.id}/remove`, member, {})).status, 404);
  const memberCreated = await call("workspaces", member, {
    name: "member-ws",
    harness: "omp",
  });
  assert.equal(memberCreated.status, 202);
  const memberWorkspace = publicWorkspace.parse(await memberCreated.json());
  await waitForProvisioning(memberWorkspace.id, member);
  assert.equal(
    (
      await call(`workspaces/${memberWorkspace.id}/vpn`, member, {
        vpnId: vpn.id,
        enabled: true,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call(`vpns/${vpn.id}/workspaces`, admin, {
        workspaceId: memberWorkspace.id,
      })
    ).status,
    204,
  );
  const memberVpns = vpnsResponse.parse(
    await (await call("vpns", member)).json(),
  );
  assert.deepEqual(
    memberVpns.vpns.map(({ id }) => id),
    [vpn.id],
  );
  assert.equal(
    (
      await call(`vpns/${vpn.id}/workspaces/remove`, member, {
        workspaceId: memberWorkspace.id,
      })
    ).status,
    204,
  );
  const afterDetach = portalState.parse(
    await (await call("portal", member)).json(),
  );
  assert.ok(afterDetach.mode === "accounts");
  const detached = afterDetach.workspaces.find(
    ({ id }) => id === memberWorkspace.id,
  );
  assert.equal(detached?.vpnId, null);
  assert.equal(detached?.vpnEnabled, true);

  assert.equal(
    (
      await call(`vpns/${vpn.id}/workspaces/remove`, admin, {
        workspaceId: workspace.id,
      })
    ).status,
    204,
  );
  assert.equal((await call(`vpns/${vpn.id}/remove`, admin, {})).status, 204);
  assert.deepEqual(
    vpnsResponse.parse(await (await call("vpns", admin)).json()),
    { vpns: [] },
  );
});
