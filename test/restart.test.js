import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate } from "node:timers/promises";

// Drive the real request handler with independently controlled SSH and broker replies.
const actions = ["stop", "kill"];
const delays = ["command", "check", "start"];
const services = {};
const pending = {};
let onRequest;
function defer(command) {
  pending[command] = Promise.withResolvers();
  return pending[command].promise;
}

mock.module("fs/promises", { exports: { default: {
  readFile: async () => JSON.stringify({ sites: { site: { operatingSystem: "test", services } }, topics: {} }),
  writeFile: async () => {}
}}});
mock.module("../dist/config.js", { exports: { default: {
  service: { name: "test" },
  clientsKeepAliveInterval: 60000,
  commands: { test: { startService: "start", killService: "kill", checkService: "check" } }
}}});
mock.module("../dist/common/service-broker.js", { exports: { default: {
  advertise: async (_, handler) => { onRequest = handler },
  requestTo: () => defer("stop"),
  notifyTo() {}
}}});
mock.module("../dist/common/service-manager.js", { exports: { shutdown$: {} } });
mock.module("../dist/tunnels.js", { exports: { createTunnel() {}, destroyTunnel() {} } });
mock.module("../dist/common/util.js", { exports: {
  ssh: (_, command) => defer(command), interpolate: command => command, scp() {}
}});

for (const action of actions) {
  for (const late of delays) {
    services[action + late] = { serviceName: action + late, status: "STOPPED" };
  }
}
mock.timers.enable({ apis: ["setInterval"] });
await import("../dist/index.js");
onRequest({ header: { from: "client", method: "clientLogin" } });

for (const action of actions) {
  for (const late of delays) {
    test(`${action} with a late ${late} reply preserves the new run`, async () => {
      const args = { siteName: "site", serviceName: action + late, pid: "123" };
      const request = method => onRequest({ header: { from: "client", method, args } });
      delete pending.check;
      await request("startService");
      const first = pending.start;
      request("serviceCheckIn");
      const stopping = request(action + "Service");
      if (late !== "command") {
        pending[action].resolve();
        await stopping;
      }
      if (late === "start") pending.check.reject();
      else first.resolve();
      await setImmediate();
      await request("startService");
      if (late === "command") {
        pending[action].resolve();
        await stopping;
        assert.equal(pending.check, undefined);
      } else {
        // Even a reused PID must not let the old callback stop the new run.
        request("serviceCheckIn");
        if (late === "start") first.resolve();
        else pending.check.reject();
      }
      await setImmediate();
      const login = onRequest({ header: { from: args.serviceName, method: "clientLogin" } });
      const service = JSON.parse(login.payload).sites.site.services[args.serviceName];
      assert.equal(service.status, late === "command" ? "STARTING" : "STARTED");
    });
  }
}
