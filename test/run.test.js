"use strict";
// Runs main.js and post.js against a local fake API. No real servers are created.
const http = require("http");
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const assert = require("assert");
const L = require("../src/lib");

const sshStub = net.createServer((s) => { s.on("error", () => {}); s.end("SSH-2.0-OpenSSH_9.6\r\n"); });
let calls = [];
let scenario = "basic";
let polls = 0;
let posts = 0;

function serverFor(id) {
  polls++;
  if (scenario === "basic") {
    if (polls === 1) return { status: 500, body: { error: "Internal Server Error", code: "internal_error" } };
    const active = polls >= 3;
    return { body: { server: { id, status: active ? "ACTIVE" : "PROVISIONING", ipv4: active ? "127.0.0.1" : null } } };
  }
  if (scenario === "nat") {
    return { body: { server: { id, status: "ACTIVE", ipv4: null, ipv6: "2001:db8::10", nat: { ipv4: "127.0.0.1", sshPort: sshStub.address().port, portStart: 20000, portCount: 20 } } } };
  }
  if (scenario === "nat-host") {
    return { body: { server: { id, status: "ACTIVE", ipv4: null, ipv6: null, nat: { host: "127.0.0.1", sshPort: sshStub.address().port } } } };
  }
  if (scenario === "ipv6") {
    return { body: { server: { id, status: "ACTIVE", ipv4: null, ipv6: "2001:db8::11", nat: null } } };
  }
  if (scenario === "stopped") return { body: { server: { id, status: "STOPPED", ipv4: null } } };
  if (scenario === "flaky") return { status: 503, body: { error: "Busy, retry", code: "busy" } };
  return { status: 404, body: { error: "not found" } };
}

const api = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    calls.push({ m: req.method, u: req.url, h: req.headers, body: body && JSON.parse(body) });
    res.setHeader("Content-Type", "application/json");
    const send = (status, obj, headers = {}) => {
      res.statusCode = status;
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      res.end(JSON.stringify(obj));
    };
    if (req.method === "POST" && req.url === "/servers") {
      posts++;
      if (scenario === "basic" && posts === 1) return send(503, { error: "Busy, retry", code: "busy" }, { "Retry-After": "0" });
      if (scenario === "basic" && posts === 2) return send(409, { error: "Request in progress", code: "in_progress" });
      return send(202, { server: { id: "srv_1", status: "PROVISIONING", ipv4: null } });
    }
    if (req.method === "GET" && req.url === "/servers/srv_1") {
      const r = serverFor("srv_1");
      return send(r.status || 200, r.body);
    }
    if (req.method === "DELETE" && req.url === "/servers/srv_1") {
      if (scenario === "already") return send(409, { error: "Already being destroyed" });
      if (scenario === "denied") return send(403, { error: "Forbidden", code: "forbidden" });
      if (scenario === "flaky-delete" && calls.filter((c) => c.m === "DELETE").length < 3) {
        return send(503, { error: "Busy, retry", code: "busy" }, { "Retry-After": "0" });
      }
      return send(202, { ok: true });
    }
    send(404, { error: "not found" });
  });
});

function runStep(file, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, "..", "src", file)], { env: { ...process.env, ...env } }, (e, stdout) =>
      resolve({ code: e ? e.code || 1 : 0, stdout }),
    );
  });
}

function freshEnv(base, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nh-action-"));
  const out = path.join(dir, "out"), state = path.join(dir, "state");
  fs.writeFileSync(out, ""); fs.writeFileSync(state, "");
  return {
    out, state,
    env: {
      "INPUT_API-KEY": "nh_test", "INPUT_API-URL": base, INPUT_PLAN: "vc2-1c-1gb", INPUT_REGION: "fra",
      INPUT_PROVIDER: "hetzner", "INPUT_WAIT-FOR-SSH": "true", "INPUT_SSH-PORT": String(sshStub.address().port), INPUT_TIMEOUT: "60",
      GITHUB_OUTPUT: out, GITHUB_STATE: state, GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1",
      NOCTHOST_POLL_MS: "50", NOCTHOST_DESTROY_BACKOFF_MS: "10",
      ...extra,
    },
  };
}

function outputsOf(file) {
  const o = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) o[line.slice(0, i)] = line.slice(i + 1);
  }
  return o;
}

function reset(name) {
  scenario = name; calls = []; polls = 0; posts = 0;
}

function unitTests() {
  assert.strictEqual(L.parseRetryAfter("3"), 3000);
  assert.strictEqual(L.parseRetryAfter("999"), 60000);
  assert.strictEqual(L.parseRetryAfter(new Date(10_000).toUTCString(), 5_000), 5000);
  assert.strictEqual(L.parseRetryAfter("soon"), undefined);
  assert.strictEqual(L.backoffMs(0), 500);
  assert.strictEqual(L.backoffMs(10), 8000);
  // POST with a key: network, 5xx, 409 in_progress, 429. Without a key: 429 only.
  assert.ok(L.shouldRetry("POST", { status: 0 }, true));
  assert.ok(L.shouldRetry("POST", { status: 502 }, true));
  assert.ok(L.shouldRetry("POST", { status: 409, code: "in_progress" }, true));
  assert.ok(!L.shouldRetry("POST", { status: 409, code: "conflict" }, true));
  assert.ok(!L.shouldRetry("POST", { status: 422, code: "idempotency_mismatch" }, true));
  assert.ok(!L.shouldRetry("POST", { status: 503 }, false));
  assert.ok(L.shouldRetry("POST", { status: 429 }, false));
  assert.ok(L.shouldRetry("GET", { status: 500 }, false));
  assert.ok(!L.shouldRetry("GET", { status: 404 }, false));
  assert.ok(!L.shouldRetry("DELETE", { status: 500 }, false));
  assert.strictEqual(L.errorText({ statusCode: 404, error: "Not Found", message: "Route not found" }), "Route not found");
  assert.strictEqual(L.errorText({ error: "Insufficient balance", code: "insufficient_balance" }), "Insufficient balance");
  assert.ok(L.validIdempotencyKey("abc-123"));
  assert.ok(!L.validIdempotencyKey("has space"));
  assert.ok(!L.validIdempotencyKey("x".repeat(256)));
  assert.strictEqual(L.sshCommand(L.sshTarget({ ipv4: "203.0.113.5" })), "ssh root@203.0.113.5");
  assert.strictEqual(L.sshCommand(L.sshTarget({ ipv4: null, nat: { ipv4: "198.51.100.1", sshPort: 20022 } })), "ssh -p 20022 root@198.51.100.1");
  assert.strictEqual(L.sshTarget({ ipv4: null, ipv6: "2001:db8::1" }).host, "2001:db8::1");
  assert.strictEqual(L.sshTarget({ ipv4: null, ipv6: null, nat: null }), null);
  assert.deepStrictEqual(L.parseTags("ci, e2e\nnightly"), ["ci", "e2e", "nightly"]);
}

(async () => {
  unitTests();
  await new Promise((r) => sshStub.listen(0, "127.0.0.1", r));
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const sshPort = String(sshStub.address().port);

  // 1. Create with retries (503 busy, 409 in_progress), poll through one 500, SSH wait, outputs, destroy.
  reset("basic");
  {
    const { env, out, state } = freshEnv(base, { INPUT_TAGS: "ci,e2e", "INPUT_PUBLIC-IPV4": "", "INPUT_SSH-PASSWORD-LOGIN": "" });
    const { code, stdout: log } = await runStep("main.js", env);
    assert.strictEqual(code, 0, log);
    const o = outputsOf(out);
    assert.strictEqual(o["server-id"], "srv_1");
    assert.strictEqual(o.ip, "127.0.0.1");
    assert.strictEqual(o.ipv4, "127.0.0.1");
    assert.strictEqual(o["ssh-host"], "127.0.0.1");
    assert.strictEqual(o["ssh-port"], sshPort);
    assert.strictEqual(o["ssh-command"], `ssh -p ${sshPort} root@127.0.0.1`);
    const pw = o.password;
    assert.ok(pw.length === 24 && /[a-z]/.test(pw) && /[A-Z]/.test(pw) && /\d/.test(pw) && /[^a-zA-Z0-9]/.test(pw), "password rule");
    assert.ok(log.includes(`::add-mask::${pw}`), "password masked");
    assert.ok(log.includes("::add-mask::nh_test"), "key masked");
    const creates = calls.filter((c) => c.m === "POST");
    assert.strictEqual(creates.length, 3, "two retries");
    const keys = new Set(creates.map((c) => c.h["idempotency-key"]));
    assert.strictEqual(keys.size, 1, "same Idempotency-Key on every retry");
    assert.match([...keys][0], /^[0-9a-f-]{36}$/);
    const create = creates[0];
    assert.deepStrictEqual(
      { label: create.body.label, planId: create.body.planId, regionId: create.body.regionId, providerId: create.body.providerId, tags: create.body.tags },
      { label: "gha-42-1", planId: "vc2-1c-1gb", regionId: "fra", providerId: "hetzner", tags: ["ci", "e2e"] },
    );
    assert.ok(!("publicIpv4" in create.body) && !("sshPasswordLogin" in create.body), "unset inputs are not sent");
    assert.strictEqual(create.h.authorization, "Bearer nh_test");
    assert.strictEqual(create.h["user-agent"], "nocthost-action/1.1.0");
    assert.strictEqual(create.h["x-nocthost-client"], "github-action/1.1.0");
    assert.ok(log.includes("Polling failed (1/5)"), "one 500 while polling is tolerated");
    assert.match(fs.readFileSync(state, "utf8"), /server_id=srv_1/);

    const post = await runStep("post.js", { ...env, STATE_server_id: "srv_1" });
    assert.strictEqual(post.code, 0, post.stdout);
    assert.ok(calls.some((c) => c.m === "DELETE" && c.u === "/servers/srv_1"), "post destroys");
  }

  // 2. NoctHost Cloud without public IPv4: SSH through the NAT port, no waiting for ipv4.
  reset("nat");
  {
    const { env, out } = freshEnv(base, { "INPUT_IDEMPOTENCY-KEY": "my-key-1", "INPUT_PUBLIC-IPV4": "false", "INPUT_SSH-KEY": "ssh-ed25519 AAAA test", "INPUT_SSH-PASSWORD-LOGIN": "false", "INPUT_SSH-PORT": "22" });
    const { code, stdout } = await runStep("main.js", env);
    assert.strictEqual(code, 0, stdout);
    const o = outputsOf(out);
    assert.strictEqual(o.ip, "");
    assert.strictEqual(o.ipv4, "");
    assert.strictEqual(o.ipv6, "2001:db8::10");
    assert.strictEqual(o["ssh-host"], "127.0.0.1");
    assert.strictEqual(o["ssh-port"], sshPort);
    assert.strictEqual(o["ssh-command"], `ssh -p ${sshPort} root@127.0.0.1`);
    const create = calls.find((c) => c.m === "POST");
    assert.strictEqual(create.h["idempotency-key"], "my-key-1");
    assert.strictEqual(create.body.publicIpv4, false);
    assert.strictEqual(create.body.sshPasswordLogin, false);
  }

  // 2b. NAT block that calls the address "host".
  reset("nat-host");
  {
    const { env, out } = freshEnv(base);
    const { code, stdout } = await runStep("main.js", env);
    assert.strictEqual(code, 0, stdout);
    assert.strictEqual(outputsOf(out)["ssh-host"], "127.0.0.1");
  }

  // 3. IPv6 only: active right away, SSH wait skipped with a warning.
  reset("ipv6");
  {
    const { env, out } = freshEnv(base, { "INPUT_SSH-PORT": "22" });
    const { code, stdout } = await runStep("main.js", env);
    assert.strictEqual(code, 0, stdout);
    const o = outputsOf(out);
    assert.strictEqual(o["ssh-host"], "2001:db8::11");
    assert.strictEqual(o["ssh-port"], "22");
    assert.strictEqual(o["ssh-command"], "ssh root@2001:db8::11");
    assert.match(stdout, /::warning::/);
  }

  // 4. STOPPED fails at once instead of waiting for the timeout.
  reset("stopped");
  {
    const { env } = freshEnv(base);
    const t0 = Date.now();
    const { code, stdout } = await runStep("main.js", env);
    assert.strictEqual(code, 1);
    assert.match(stdout, /::error::Server srv_1 is STOPPED/);
    assert.ok(Date.now() - t0 < 10000);
  }

  // 5. Five consecutive transient poll failures give up.
  reset("flaky");
  {
    const { env } = freshEnv(base);
    const { code, stdout } = await runStep("main.js", env);
    assert.strictEqual(code, 1);
    assert.match(stdout, /Gave up polling server srv_1/);
    assert.strictEqual(polls, 5);
  }

  // 6. ssh-password-login false without a key is refused before anything is bought.
  reset("basic");
  {
    const { env } = freshEnv(base, { "INPUT_SSH-PASSWORD-LOGIN": "false" });
    const { code, stdout } = await runStep("main.js", env);
    assert.strictEqual(code, 1);
    assert.match(stdout, /needs ssh-key/);
    assert.strictEqual(calls.length, 0);
  }

  // 7. Post step: 409 "Already being destroyed" counts as success.
  reset("already");
  {
    const { env } = freshEnv(base);
    const { code, stdout } = await runStep("post.js", { ...env, STATE_server_id: "srv_1" });
    assert.strictEqual(code, 0, stdout);
    assert.match(stdout, /already being destroyed/);
    assert.strictEqual(calls.filter((c) => c.m === "DELETE").length, 1);
  }

  // 8. A permanent destroy error fails at once instead of burning five attempts.
  reset("denied");
  {
    const { env } = freshEnv(base);
    const { code, stdout } = await runStep("post.js", { ...env, STATE_server_id: "srv_1" });
    assert.strictEqual(code, 1);
    assert.match(stdout, /Could not destroy server srv_1/);
    assert.strictEqual(calls.filter((c) => c.m === "DELETE").length, 1);
  }

  // 9. Transient destroy errors keep their bounded retry path.
  reset("flaky-delete");
  {
    const { env } = freshEnv(base);
    const { code, stdout } = await runStep("post.js", { ...env, STATE_server_id: "srv_1" });
    assert.strictEqual(code, 0, stdout);
    assert.strictEqual(calls.filter((c) => c.m === "DELETE").length, 3);
    assert.match(stdout, /Destroyed server srv_1/);
  }

  console.log("ok: unit helpers, idempotent create retries, poll tolerance, NAT/IPv6 outputs, fail-fast statuses, bounded destroy retries");
  api.close(); sshStub.close();
})().catch((e) => { console.error(e); process.exit(1); });
