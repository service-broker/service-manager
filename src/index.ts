import type { Message, MessageWithHeader } from "@service-broker/client-node";
import assert from "assert";
import type { ChildProcess } from "child_process";
import dotenv from "dotenv";
import fsp from "fs/promises";
import * as rxjs from "rxjs";
import { tmpName } from "tmp";
import logger from "./common/logger.js";
import sb from "./common/service-broker.js";
import { shutdown$ } from "./common/service-manager.js";
import { interpolate, scp, ssh } from "./common/util.js";
import config from "./config.js";
import { createTunnel, destroyTunnel } from "./tunnels.js";

interface Site {
  siteName: string;
  hostName: string;
  operatingSystem: string;
  deployFolder: string;
  serviceBrokerUrl: string;
  services: Record<string, Service>
  tunnels: Record<number, Tunnel>
}

interface Service {
  serviceName: string;
  repoUrl: string;
  repoTag?: string;
  startCommand?: string;
  status: ServiceStatus;
  pid?: string;
  endpointId?: string;
  lastCheckedIn?: number;
}

interface Tunnel {
  toHost: string
  toPort: number
}

enum ServiceStatus {
  STOPPED = "STOPPED",
  STOPPING = "STOPPING",
  STARTED = "STARTED",
  STARTING = "STARTING",
}

interface Patch {
  op: string;
  path: string;
  value?: any;
}

interface Client {
  endpointId: string;
  viewLog?: {
    stdoutProc: ChildProcess,
    stderrProc: ChildProcess,
  }
  viewTopic?: string;
}

interface Topic {
  topicName: string;
  historySize: number;
}

interface State {
  sites: Record<string, Site>
  topics: Record<string, Topic>
}


const clients: Record<string, Client> = {}
const state: State = await loadState()
const stateChange$ = new rxjs.Subject<Patch>()
const topicHistory: Record<string, string[]> = {}
//identifies the current run of each service, so callbacks from a previous run can't change the state of a newer one
//kept outside of Service so it isn't persisted or broadcast
const serviceRuns = new WeakMap<Service, object>()

for (const topic of Object.values(state.topics)) {
  sb.subscribe(topic.topicName, (text: string) => onTopicMessage(topic, text))
}


rxjs.merge(
  rxjs.interval(config.clientsKeepAliveInterval).pipe(
    rxjs.tap(clientsKeepAlive)
  ),
  stateChange$.pipe(
    rxjs.tap(broadcastStateUpdate)
  ),
  stateChange$.pipe(
    rxjs.auditTime(1000),
    rxjs.tap(saveState)
  )
).subscribe({
  error(err) {
    logger.error('FATAL', new Error('Job failed', { cause: err }))
    shutdown$.next()
  }
})

async function loadState(): Promise<State> {
  try {
    const text = await fsp.readFile("state.json", "utf8");
    const state = JSON.parse(text) as State
    for (const siteName in state.sites) {
      const site = state.sites[siteName]
      if (!site.tunnels) site.tunnels = {}
      for (const fromPort in site.tunnels) {
        const {toHost, toPort} = site.tunnels[fromPort]
        createTunnel(site.hostName, Number(fromPort), toHost, toPort)
      }
    }
    return state
  }
  catch (err) {
    return {sites: {}, topics: {}};
  }
}

function saveState() {
  fsp.writeFile("state.json", JSON.stringify(state))
    .catch(logger.error)
}


sb.advertise(config.service, onRequest)
  .then(() => logger.info(config.service.name + " service started"))

function onRequest(req: MessageWithHeader): Message|void|Promise<Message|void> {
  assert(typeof req.header.from == 'string')
  const method = req.header.method;
  const args: any = req.header.args || {};
  if (method == "clientLogin") return clientLogin(args.password, req.header.from);
  else if (method == "serviceCheckIn") return serviceCheckIn(args.siteName, args.serviceName, args.pid, req.header.from);

  const client = clients[req.header.from];
  if (!client) throw new Error("Unauthorized");
  else if (method == "addSite") return addSite(args.siteName, args.hostName, args.deployFolder, args.serviceBrokerUrl);
  else if (method == "removeSite") return removeSite(args.siteName);
  else if (method == "deployService") return deployService(args.siteName, args.serviceName, args.repoUrl, args.repoTag, args.startCommand);
  else if (method == "undeployService") return undeployService(args.siteName, args.serviceName);
  else if (method == "startService") return startService(args.siteName, args.serviceName);
  else if (method == "stopService") return stopService(args.siteName, args.serviceName);
  else if (method == "killService") return killService(args.siteName, args.serviceName);
  else if (method == "viewServiceLogs") return viewServiceLogs(args.siteName, args.serviceName, args.lines);
  else if (method == "setServiceStatus") return setServiceStatus(args.siteName, args.serviceName, args.newStatus);
  else if (method == "updateService") return updateService(args.siteName, args.serviceName);
  else if (method == "getServiceConf") return getServiceConf(args.siteName, args.serviceName);
  else if (method == "updateServiceConf") return updateServiceConf(args.siteName, args.serviceName, args.serviceConf);
  else if (method == "addTopic") return addTopic(args.topicName, args.historySize);
  else if (method == "removeTopic") return removeTopic(args.topicName);
  else if (method == "subscribeTopic") return subscribeTopic(client, args.topicName);
  else if (method == "unsubscribeTopic") return unsubscribeTopic(client);
  else if (method == "addTunnel") return addTunnel(args.siteName, args.fromPort, args.toHost, args.toPort)
  else if (method == "removeTunnel") return removeTunnel(args.siteName, args.fromPort)
  else throw new Error("Unknown method " + method);
}


function clientLogin(password: string, endpointId: string): Message {
  if (password != config.password) throw new Error("Wrong password");
  if (clients[endpointId]) throw new Error("Already logged in");
  logger.info("Client connected", endpointId);
  clients[endpointId] = {endpointId};
  return {
    header: {serverTime: Date.now()},
    payload: JSON.stringify({
      ...state,
      config: {
        startCommand: config.startCommand
      }
    })
  };
}

function broadcastStateUpdate(patch: Patch) {
  Object.values(clients).forEach(client => {
    sb.notifyTo(client.endpointId, "service-manager-client", {
      header: {method: "onStateUpdate"},
      payload: JSON.stringify([patch])
    })
  })
}

function clientsKeepAlive() {
  for (const client of Object.values(clients)) {
    sb.requestTo(client.endpointId, "service-manager-client", {header: {method: "ping"}})
      .catch(err => onClientError(client, err))
  }
}

function onClientError(client: Client, err: Error) {
  logger.info("Client disconnected", client.endpointId, JSON.stringify(err.message));
  delete clients[client.endpointId];
}


async function addSite(siteName: string, hostName: string, deployFolder: string, serviceBrokerUrl: string): Promise<void> {
  assert(siteName && hostName && deployFolder && serviceBrokerUrl, "Missing args");
  assert(!state.sites[siteName], "Site already exists");
  if (deployFolder.startsWith("~/")) deployFolder = deployFolder.slice(2);
  if (deployFolder.endsWith("/")) deployFolder = deployFolder.slice(0, -1);
  const operatingSystem = await getOperatingSystem(hostName);

  const site: Site = {
    siteName,
    hostName,
    operatingSystem,
    deployFolder,
    serviceBrokerUrl,
    services: {},
    tunnels: {},
  };
  site.services = await getDeployedServices(site);

  state.sites[siteName] = site;
  stateChange$.next({op: "add", path: `/sites/${siteName}`, value: site});
}

async function getOperatingSystem(hostName: string): Promise<string> {
  try {
    await ssh(hostName, "ls");
    return "unix";
  }
  catch (err) {
    return "windows";
  }
}

async function getDeployedServices(site: Site): Promise<Record<string, Service>> {
  const commands = config.commands[site.operatingSystem];
  let output = await ssh(site.hostName, interpolate(commands.listServices, {deployFolder: site.deployFolder}));
  output.stdout = output.stdout.trim();
  const serviceNames = output.stdout ? output.stdout.split(/\s+/) : [];
  const services: Record<string, Service> = {}

  for (const serviceName of serviceNames) {
    const envInfo = await readServiceConf(site, serviceName);
    assert(envInfo.REPO_URL, "Missing env REPO_URL for service " + serviceName)
    services[serviceName] = {
      serviceName,
      repoUrl: envInfo.REPO_URL,
      repoTag: envInfo.REPO_TAG,
      startCommand: envInfo.START_COMMAND,
      status: ServiceStatus.STOPPED
    };
    if (envInfo.SITE_NAME != site.siteName) {
      envInfo.SITE_NAME = site.siteName;
      await writeServiceConf(site, serviceName, envInfo);
    }
  }
  return services;
}


function removeSite(siteName: string): void {
  assert(siteName, "Missing args");
  assert(state.sites[siteName], "Site not found");
  assert(!isSiteActive(state.sites[siteName]), "Site active");

  delete state.sites[siteName];
  stateChange$.next({op: "remove", path: `/sites/${siteName}`});
}

function isSiteActive(site: Site): boolean {
  return Object.values(site.services).some(x => x.status != ServiceStatus.STOPPED)
    || Object.values(site.tunnels).length > 0
}


async function deployService(siteName: string, serviceName: string, repoUrl: string, repoTag: string|undefined, startCommand: string|undefined): Promise<Message> {
  assert(siteName && serviceName && repoUrl, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  assert(!site.services[serviceName], "Service exists");

  const commands = config.commands[site.operatingSystem];
  let output = await ssh(site.hostName, interpolate(commands.deployService, {
    deployFolder: site.deployFolder,
    serviceName,
    repoUrl,
    repoTag: repoTag || "master",
  }))
  await writeServiceConf(site, serviceName, {
    REPO_URL: repoUrl,
    REPO_TAG: repoTag,
    START_COMMAND: startCommand,
    SERVICE_BROKER_URL: site.serviceBrokerUrl,
    SITE_NAME: siteName,
    SERVICE_NAME: serviceName,
  })
  site.services[serviceName] = {
    serviceName,
    repoUrl,
    repoTag,
    startCommand,
    status: ServiceStatus.STOPPED
  };
  stateChange$.next({op: "add", path: `/sites/${siteName}/services/${serviceName}`, value: site.services[serviceName]});
  return {payload: JSON.stringify(output)};
}

async function readServiceConf(site: Site, serviceName: string): Promise<Record<string, string|undefined>> {
  const commands = config.commands[site.operatingSystem];
  const output = await ssh(site.hostName, interpolate(commands.readServiceConf, {deployFolder: site.deployFolder, serviceName}));
  return dotenv.parse(output.stdout);
}

async function writeServiceConf(site: Site, serviceName: string, props: Record<string, string|undefined>): Promise<void> {
  const file = await new Promise<string>((fulfill, reject) => tmpName((err, path) => err ? reject(err) : fulfill(path)))
  const text = Object.keys(props)
    .filter(name => props[name] != undefined)
    .map(name => `${name}=${props[name]}`)
    .join('\n')
  await fsp.writeFile(file, text)
  await scp(file, `${site.hostName}:${site.deployFolder}/${serviceName}/.env`);
  await fsp.unlink(file)
}


async function undeployService(siteName: string, serviceName: string): Promise<void> {
  assert(siteName && serviceName, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");
  assert(service.status == ServiceStatus.STOPPED, "Service not stopped");

  const commands = config.commands[site.operatingSystem];
  await ssh(site.hostName, interpolate(commands.undeployService, {deployFolder: site.deployFolder, serviceName}));
  delete site.services[serviceName];
  stateChange$.next({op: "remove", path: `/sites/${siteName}/services/${serviceName}`});
}


async function startService(siteName: string, serviceName: string): Promise<void> {
  assert(siteName && serviceName, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");
  assert(service.status == ServiceStatus.STOPPED, "Service not stopped");

  const run = {};
  serviceRuns.set(service, run);

  const commands = config.commands[site.operatingSystem];
  ssh(site.hostName, interpolate(commands.startService, {
      deployFolder: site.deployFolder,
      serviceName,
      startCommand: service.startCommand || config.startCommand
    }))
    .catch(err => "OK")
    .then(() => {
      if (serviceRuns.get(service) == run) setStopped(site, service);
    })

  service.status = ServiceStatus.STARTING;
  stateChange$.next({op: "replace", path: `/sites/${siteName}/services/${serviceName}/status`, value: service.status});
}

function setStopped(site: Site, service: Service) {
  if (service.status == ServiceStatus.STOPPED) return;
  service.status = ServiceStatus.STOPPED;
  service.pid = undefined;
  service.endpointId = undefined;
  service.lastCheckedIn = undefined;
  stateChange$.next({op: "replace", path: `/sites/${site.siteName}/services/${service.serviceName}`, value: service});
}


async function stopService(siteName: string, serviceName: string): Promise<void> {
  assert(siteName && serviceName, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");
  assert(service.status == ServiceStatus.STARTED, "Service not started");
  const endpointId = service.endpointId;
  assert(endpointId, "FATAL endpointId null");

  await requestStop(site, service, 6, () =>
    sb.requestTo(endpointId, "service-manager-client", {header: {method: "shutdown", pid: service.pid}})
  );
}


async function killService(siteName: string, serviceName: string): Promise<void> {
  assert(siteName && serviceName, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");
  assert(service.status == ServiceStatus.STARTED || service.status == ServiceStatus.STOPPING, "Service not started or stopping");

  const commands = config.commands[site.operatingSystem];
  await requestStop(site, service, 3, () =>
    ssh(site.hostName, interpolate(commands.killService, {pid: service.pid}))
  );
}


async function requestStop(site: Site, service: Service, timeout: number, send: () => Promise<unknown>): Promise<void> {
  const run = serviceRuns.get(service);
  const pid = service.pid;
  const isCurrent = () => serviceRuns.get(service) === run && service.pid === pid;

  await send();
  if (!isCurrent()) return;

  if (service.status != ServiceStatus.STOPPING) {
    service.status = ServiceStatus.STOPPING;
    stateChange$.next({op: "replace", path: `/sites/${site.siteName}/services/${service.serviceName}/status`, value: service.status});
  }

  // Keep monitoring in the background so the caller only waits for the command.
  const commands = config.commands[site.operatingSystem];
  ssh(site.hostName, interpolate(commands.checkService, {pid, timeout}))
    .catch(() => {
      if (isCurrent()) setStopped(site, service);
    });
}


async function viewServiceLogs(siteName: string, serviceName: string, lines: number): Promise<Message> {
  assert(siteName && serviceName && lines, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");

  const commands = config.commands[site.operatingSystem];
  let output = await ssh(site.hostName, interpolate(commands.viewServiceLogs, {deployFolder: site.deployFolder, serviceName, lines}));
  return {payload: JSON.stringify(output)};
}


function setServiceStatus(siteName: string, serviceName: string, newStatus: ServiceStatus): void {
  assert(siteName && serviceName && newStatus, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");

  if (service.status != newStatus) {
    service.status = newStatus;
    stateChange$.next({op: "replace", path: `/sites/${siteName}/services/${serviceName}/status`, value: service.status});
  }
}


async function updateService(siteName: string, serviceName: string): Promise<Message> {
  assert(siteName && serviceName, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");

  const commands = config.commands[site.operatingSystem];
  let output = await ssh(site.hostName, interpolate(commands.updateService, {
    deployFolder: site.deployFolder,
    serviceName,
    repoUrl: service.repoUrl,
    repoTag: service.repoTag || "master"
  }))
  return {payload: JSON.stringify(output)};
}


async function getServiceConf(siteName: string, serviceName: string): Promise<Message> {
  assert(siteName && serviceName, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");

  const props = await readServiceConf(site, serviceName);
  return {header: {serviceConf: props}};
}

async function updateServiceConf(siteName: string, serviceName: string, serviceConf: Record<string, string>): Promise<void> {
  assert(siteName && serviceName, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");

  await writeServiceConf(site, serviceName, serviceConf);
  service.repoUrl = serviceConf.REPO_URL || service.repoUrl;
  service.repoTag = serviceConf.REPO_TAG || undefined;
  service.startCommand = serviceConf.START_COMMAND || undefined;
  stateChange$.next({op: "replace", path: `/sites/${siteName}/services/${serviceName}`, value: service});
}


function serviceCheckIn(siteName: string, serviceName: string, pid: string, endpointId: string): void {
  assert(siteName && serviceName && pid && endpointId, "Missing args");
  const site = state.sites[siteName];
  assert(site, "Site not found");
  const service = site.services[serviceName];
  assert(service, "Service not exists");

  if (service.status == ServiceStatus.STARTED && service.pid == pid && service.endpointId == endpointId) {
    service.lastCheckedIn = Date.now();
  }
  else {
    service.status = ServiceStatus.STARTED;
    service.pid = pid;
    service.endpointId = endpointId;
    service.lastCheckedIn = Date.now();
    stateChange$.next({op: "replace", path: `/sites/${siteName}/services/${serviceName}`, value: service});
  }
}


async function addTopic(topicName: string, historySize: number): Promise<void> {
  assert(topicName && historySize, "Missing args");
  assert(!state.topics[topicName], "Topic already exists");

  const topic = {topicName, historySize};
  await sb.subscribe(topic.topicName, (text: string) => onTopicMessage(topic, text));

  state.topics[topicName] = topic;
  stateChange$.next({op: "add", path: `/topics/${topicName}`, value: state.topics[topicName]});
}

async function removeTopic(topicName: string): Promise<void> {
  assert(topicName, "Missing args");
  assert(state.topics[topicName], "Topic not exists");

  await sb.unsubscribe(topicName);

  delete state.topics[topicName];
  stateChange$.next({op: "remove", path: `/topics/${topicName}`});
}

function subscribeTopic(client: Client, topicName: string): Message {
  assert(client && topicName, "Missing args");
  const topic = state.topics[topicName];
  assert(topic, "Topic not found");

  client.viewTopic = topicName;
  return {payload: JSON.stringify(topicHistory[topicName] || [])};
}

function unsubscribeTopic(client: Client): void {
  client.viewTopic = undefined;
}

function onTopicMessage(topic: Topic, text: string) {
  const history = topicHistory[topic.topicName] || (topicHistory[topic.topicName] = []);
  history.push(text);
  if (history.length > topic.historySize) history.shift();

  Object.values(clients).forEach(client => {
    if (client.viewTopic == topic.topicName)
      sb.notifyTo(client.endpointId, "service-manager-client", {header: {method: "onTopicMessage"}, payload: text});
  })
}


function addTunnel(siteName: unknown, fromPort: unknown, toHost: unknown, toPort: unknown) {
  assert(
    typeof siteName == "string"
    && typeof fromPort == "number"
    && typeof toHost == "string"
    && typeof toPort == "number", "Bad args"
  )
  const site = state.sites[siteName]
  assert(site, "Site not found")
  assert(!site.tunnels[fromPort], "Tunnel exists")

  site.tunnels[fromPort] = {toHost, toPort}
  stateChange$.next({op: "add", path: `/sites/${siteName}/tunnels/${fromPort}`, value: site.tunnels[fromPort]})
  createTunnel(site.hostName, fromPort, toHost, toPort)
}

function removeTunnel(siteName: unknown, fromPort: unknown) {
  assert(
    typeof siteName == "string"
    && typeof fromPort == "number", "Bad args"
  )
  const site = state.sites[siteName]
  assert(site, "Site not found")
  assert(site.tunnels[fromPort], "Tunnel not exists")

  delete site.tunnels[fromPort]
  stateChange$.next({op: "remove", path: `/sites/${siteName}/tunnels/${fromPort}`})
  destroyTunnel(site.hostName, fromPort)
}
