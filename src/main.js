"use strict";
const crypto = require("crypto");
const L = require("./lib");

// Consecutive transient poll failures (network, timeout, 5xx, 429) tolerated before giving up.
const MAX_POLL_ERRORS = 5;

async function run() {
  const key = L.input("api-key");
  if (!key) throw new Error("api-key is required");
  L.mask(key);
  const base = L.input("api-url", L.DEFAULT_API_URL);
  const timeout = Number(L.input("timeout", "600")) * 1000;
  const pollMs = Number(process.env.NOCTHOST_POLL_MS) || 5000;
  const runId = process.env.GITHUB_RUN_ID || String(Date.now());
  const attempt = process.env.GITHUB_RUN_ATTEMPT || "1";
  const label = L.input("label", `gha-${runId}-${attempt}`);
  const password = L.makePassword();
  L.mask(password);

  const body = {
    label,
    planId: L.input("plan", "vc2-1c-1gb"),
    regionId: L.input("region", "ams"),
    password,
  };
  const provider = L.input("provider");
  if (provider) body.providerId = provider;
  const osId = L.input("os-id");
  if (osId) body.osId = Number(osId);
  const sshKey = L.input("ssh-key");
  if (sshKey) body.sshKey = sshKey;
  const publicIpv4 = L.parseBool(L.input("public-ipv4"), "public-ipv4");
  if (publicIpv4 !== undefined) body.publicIpv4 = publicIpv4;
  const passwordLogin = L.parseBool(L.input("ssh-password-login"), "ssh-password-login");
  if (passwordLogin !== undefined) {
    if (passwordLogin === false && !sshKey) throw new Error("ssh-password-login: false needs ssh-key");
    body.sshPasswordLogin = passwordLogin;
  }
  const tags = L.parseTags(L.input("tags"));
  if (tags.length) body.tags = tags;

  // One key per create call, reused on every retry, so a dropped connection
  // never buys a second server.
  const idempotencyKey = L.input("idempotency-key") || crypto.randomUUID();
  if (!L.validIdempotencyKey(idempotencyKey)) {
    throw new Error("idempotency-key must be 1-255 printable ASCII characters without spaces");
  }

  L.info(`Creating ${body.planId} in ${body.regionId}${provider ? ` on ${provider}` : ""} as ${label}`);
  const created = await L.api(base, key, "POST", "/servers", body, { idempotencyKey });
  const id = created && created.server && created.server.id;
  if (!id) throw new Error("API did not return a server id");
  // Save first, so the post step destroys the server even if waiting fails.
  L.saveState("server_id", id);
  L.setOutput("server-id", id);
  L.setOutput("password", password);

  const directPort = Number(L.input("ssh-port", "22"));
  const deadline = Date.now() + timeout;
  let server = created.server;
  let pollErrors = 0;
  while (server.status !== "ACTIVE" || !L.sshTarget(server, directPort)) {
    const why = L.FAIL_STATUSES[server.status];
    if (why) throw new Error(`Server ${id} ${why}`);
    if (Date.now() > deadline) throw new Error(`Server ${id} not active after ${timeout / 1000}s (status ${server.status})`);
    await L.sleep(pollMs);
    try {
      server = (await L.api(base, key, "GET", `/servers/${id}`, undefined, { retries: 0 })).server;
      pollErrors = 0;
    } catch (e) {
      if (!L.isTransient(e)) throw e;
      pollErrors++;
      if (pollErrors >= MAX_POLL_ERRORS) throw new Error(`Gave up polling server ${id}: ${e.message}`);
      L.info(`Polling failed (${pollErrors}/${MAX_POLL_ERRORS}): ${e.message}`);
      if (e.retryAfter) await L.sleep(e.retryAfter);
    }
  }

  const target = L.sshTarget(server, directPort);
  const cmd = L.sshCommand(target);
  L.info(
    target.kind === "nat"
      ? `Server ${id} is active, no public IPv4: SSH via ${target.host} port ${target.port}`
      : `Server ${id} is active at ${target.host}`,
  );
  L.setOutput("ip", server.ipv4 || "");
  L.setOutput("ipv4", server.ipv4 || "");
  L.setOutput("ipv6", server.ipv6 || "");
  L.setOutput("ssh-host", target.host);
  L.setOutput("ssh-port", String(target.port));
  L.setOutput("ssh-command", cmd);

  if (L.input("wait-for-ssh", "true") === "true") {
    if (target.kind === "ipv6") {
      // GitHub-hosted runners have no IPv6 route, so a check would only burn the timeout.
      L.info(`::warning::Server ${id} has only IPv6 (${target.host}); skipping the SSH wait. GitHub-hosted runners usually cannot reach IPv6.`);
      return;
    }
    while (!(await L.portOpen(target.host, target.port))) {
      if (Date.now() > deadline) throw new Error(`SSH on ${target.host}:${target.port} not reachable in time`);
      await L.sleep(3000);
    }
    L.info(`SSH port ${target.port} on ${target.host} is open`);
  }
}

run().catch((e) => L.fail(e.message));
