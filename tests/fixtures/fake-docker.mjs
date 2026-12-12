#!/usr/bin/env node
// Minimal stateful Docker CLI double for runtime unit tests. It implements only
// the commands the workspace manager uses and records every argv for assertions.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

const statePath = process.env.FAKE_DOCKER_STATE;
const logPath = process.env.FAKE_DOCKER_LOG;
if (!statePath || !logPath) {
  console.error("FAKE_DOCKER_STATE and FAKE_DOCKER_LOG are required");
  process.exit(2);
}

const readState = () =>
  existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8"))
    : { containers: {}, volumes: {}, networks: {} };
const state = readState();
const save = () => writeFileSync(statePath, JSON.stringify(state));
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const args = process.argv.slice(2);
appendFileSync(logPath, `${JSON.stringify({ args })}\n`);

const valueFlags = new Set([
  "--name",
  "--network",
  "--publish",
  "--volume",
  "--cap-add",
  "--cap-drop",
  "--device",
  "--entrypoint",
  "--user",
  "--shm-size",
  "--pids-limit",
  "--security-opt",
  "--memory",
  "--cpus",
  "--restart",
  "-e",
  "--label",
  "--filter",
  "--format",
  "--driver",
  "--time",
]);

function sizeBytes(value) {
  const match = /^([1-9][0-9]*)([bkmg]?)$/i.exec(value);
  if (match === null) return 0;
  const unit = (match[2] ?? "b").toLowerCase();
  const multiplier =
    unit === "g"
      ? 1024 ** 3
      : unit === "m"
        ? 1024 ** 2
        : unit === "k"
          ? 1024
          : 1;
  return Number(match[1]) * multiplier;
}

function parseContainerCreate(command) {
  const container = {
    Id: "",
    Name: "",
    Config: { Image: "", User: null, Labels: {}, Env: [], Cmd: [] },
    HostConfig: {
      NetworkMode: "",
      CapAdd: [],
      CapDrop: [],
      Devices: [],
      PortBindings: {},
      Binds: [],
      SecurityOpt: [],
      Memory: 0,
      NanoCpus: 0,
      PidsLimit: 0,
      ShmSize: 67_108_864,
    },
    State: { Status: "created" },
  };
  const labels = {};
  let name = "";
  let image = "";
  for (let index = 0; index < command.length; index += 1) {
    const arg = command[index];
    if (arg === "create") continue;
    if (arg === "--name") {
      name = command[++index];
      continue;
    }
    if (arg === "--label") {
      const label = command[++index];
      const equals = label.indexOf("=");
      labels[label.slice(0, equals)] = label.slice(equals + 1);
      continue;
    }
    if (arg === "--network") {
      container.HostConfig.NetworkMode = command[++index];
      continue;
    }
    if (arg === "--publish") {
      const mapping = command[++index];
      const [host, rest] = mapping.split(":");
      const [target, proto = "tcp"] = rest.split("/");
      const key = `${target}/${proto}`;
      container.HostConfig.PortBindings[key] = [{ HostPort: host }];
      continue;
    }
    if (arg === "--volume") {
      container.HostConfig.Binds.push(command[++index]);
      continue;
    }
    if (arg === "--cap-add") {
      container.HostConfig.CapAdd.push(command[++index]);
      continue;
    }
    if (arg === "--cap-drop") {
      container.HostConfig.CapDrop.push(command[++index]);
      continue;
    }
    if (arg === "--device") {
      const device = command[++index];
      container.HostConfig.Devices.push({
        PathOnHost: device,
        PathInContainer: device,
      });
      continue;
    }
    if (arg === "--entrypoint") {
      container.Config.Entrypoint = [command[++index]];
      continue;
    }
    if (arg === "--user") {
      const user = command[++index];
      container.Config.User = user.includes(":") ? user : `${user}:1000`;
      continue;
    }
    if (arg === "--shm-size") {
      container.HostConfig.ShmSize = sizeBytes(command[++index]);
      continue;
    }
    if (arg === "--pids-limit") {
      container.HostConfig.PidsLimit = Number(command[++index]);
      continue;
    }
    if (arg === "--memory") {
      container.HostConfig.Memory = sizeBytes(command[++index]);
      continue;
    }
    if (arg === "--cpus") {
      container.HostConfig.NanoCpus = Math.round(
        Number(command[++index]) * 1_000_000_000,
      );
      continue;
    }
    if (arg === "-e") {
      container.Config.Env.push(command[++index]);
      continue;
    }
    if (arg === "--security-opt") {
      container.HostConfig.SecurityOpt.push(command[++index]);
      continue;
    }
    if (valueFlags.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) fail(`unsupported create flag ${arg}`);
    if (image === "") image = arg;
    else container.Config.Cmd.push(arg);
  }
  container.Config.Image = image;
  container.Config.Labels = labels;
  container.Name = `/${name}`;
  container.Id = `id-${name}`;
  return container;
}

function findContainer(reference) {
  return (
    state.containers[reference] ??
    Object.values(state.containers).find(
      ({ Id, Name }) => Id === reference || Name === `/${reference}`,
    )
  );
}

const [command, sub] = args;
if (command === "version") {
  process.stdout.write("29.0.0\n");
} else if (command === "image" && sub === "inspect") {
  process.stdout.write(`sha256:${"a".repeat(64)}\n`);
} else if (command === "network" && sub === "inspect") {
  const network = state.networks[args[2]];
  if (!network) fail("network not found");
  process.stdout.write(
    `${JSON.stringify([
      { Name: network.Name, Driver: "bridge", Labels: network.Labels },
    ])}\n`,
  );
} else if (command === "network" && sub === "create") {
  const name = args.at(-1);
  state.networks[name] = {
    Name: name,
    Driver: "bridge",
    Labels: Object.fromEntries(
      args
        .filter((_, index) => args[index - 1] === "--label")
        .map((entry) => entry.split(/=(.*)/s).slice(0, 2)),
    ),
  };
  save();
} else if (command === "network" && sub === "remove") {
  delete state.networks[args[2]];
  save();
} else if (command === "volume" && sub === "ls") {
  process.stdout.write(
    Object.keys(state.volumes)
      .map((name) => `${name}\n`)
      .join(""),
  );
} else if (command === "volume" && sub === "inspect") {
  const volume = state.volumes[args[2]];
  if (!volume) fail("volume not found");
  process.stdout.write(`${JSON.stringify([volume])}\n`);
} else if (command === "volume" && sub === "create") {
  const name = args.at(-1);
  state.volumes[name] = {
    Name: name,
    Labels: Object.fromEntries(
      args
        .filter((_, index) => args[index - 1] === "--label")
        .map((entry) => entry.split(/=(.*)/s).slice(0, 2)),
    ),
  };
  save();
} else if (command === "volume" && sub === "remove") {
  delete state.volumes[args[2]];
  save();
} else if (command === "container" && sub === "ls") {
  const filter = args[args.indexOf("--filter") + 1];
  const name = filter.slice("name=^/".length, -1);
  const container = findContainer(name);
  if (container) process.stdout.write(`${container.Id}\n`);
} else if (command === "container" && sub === "inspect") {
  const container = findContainer(args[2]);
  if (!container) fail("container not found");
  process.stdout.write(`${JSON.stringify([container])}\n`);
} else if (
  command === "create" ||
  (command === "container" && sub === "create")
) {
  const container = parseContainerCreate(args);
  state.containers[container.Name] = container;
  save();
  process.stdout.write(`${container.Id}\n`);
} else if (command === "start") {
  const container = findContainer(args[1]);
  if (!container) fail("container not found");
  container.State.Status = "running";
  save();
} else if (command === "stop") {
  const container = findContainer(args.at(-1));
  if (!container) fail("container not found");
  container.State.Status = "stopped";
  save();
} else if (
  command === "remove" ||
  command === "rm" ||
  (command === "container" && sub === "rm")
) {
  const container = findContainer(args.at(-1));
  if (!container) fail("container not found");
  delete state.containers[container.Name];
  save();
} else if (command === "cp") {
  // Containers are fake; copy always succeeds.
} else if (command === "exec") {
  // The runtime rewrites the workspace resolver after start; other exec calls
  // represent runner probes that have no process in this fixture.
  if (args.some((arg) => arg.includes("/etc/resolv.conf"))) process.exit(0);
  console.error("no runner in fake container");
  process.exit(1);
} else {
  fail(`unsupported command ${args.join(" ")}`);
}
