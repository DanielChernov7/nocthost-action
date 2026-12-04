"use strict";
// No dependencies: Node 24 has fetch, and the runner protocol is plain files and stdout.
const fs = require("fs");
const crypto = require("crypto");
const net = require("net");

function input(name, fallback = "") {
  const v = process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
  return v === undefined || v === "" ? fallback : v.trim();
}

function appendFile(envName, line) {
  const f = process.env[envName];
  if (f) fs.appendFileSync(f, line + "\n");
}

function setOutput(k, v) {
  appendFile("GITHUB_OUTPUT", `${k}=${v}`);
}

function saveState(k, v) {
  appendFile("GITHUB_STATE", `${k}=${v}`);
}

function getState(k) {
  return process.env[`STATE_${k}`] || "";
}

function mask(v) {
  if (v) process.stdout.write(`::add-mask::${v}\n`);
}

function info(msg) {
  process.stdout.write(msg + "\n");
}

function fail(msg) {
  process.stdout.write(`::error::${msg}\n`);
  process.exitCode = 1;
}

// 24 chars, all four character classes, no spaces: passes the API's password rule.
function makePassword() {
  const pick = (set, n) =>
    Array.from(crypto.randomBytes(n), (b) => set[b % set.length]).join("");
  const chars =
    pick("abcdefghijkmnopqrstuvwxyz", 8) +
    pick("ABCDEFGHJKLMNPQRSTUVWXYZ", 6) +
    pick("23456789", 6) +
    pick("-_.+=@%", 4);
  const arr = chars.split("");
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join("");
}

const VERSION = "1.1.0";
const DEFAULT_API_URL = "https://api.nocthost.com/v1";
const REQUEST_TIMEOUT_MS = 30000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry-After: seconds or an HTTP date; capped at 60 s.
function parseRetryAfter(v, now = Date.now()) {
  if (!v) return undefined;
  const n = Number(v);
  let ms;
  if (Number.isFinite(n)) ms = n * 1000;
  else {
    const t = Date.parse(v);
    if (Number.isNaN(t)) return undefined;
    ms = t - now;
  }
  return Math.min(Math.max(ms, 0), 60000);
}

function backoffMs(attempt) {
  return Math.min(500 * 2 ** attempt, 8000);
}

// Human text from any API error shape: {error}, {error, code, details}, Fastify {statusCode, error, message}.
function errorText(json, text) {
  if (json && typeof json === "object") {
    const str = (v) => (typeof v === "string" ? v : "");
    if (str(json.code)) return str(json.error) || str(json.message);
    if (typeof json.statusCode === "number" && str(json.message)) return json.message;
    if (str(json.error) || str(json.message)) return str(json.error) || str(json.message);
  }
  return (text || "").slice(0, 300);
}

// Transient = worth retrying: network/timeout (status 0), 5xx, 429.
function isTransient(e) {
  return !e.status || e.status === 429 || e.status >= 500;
}

function shouldRetry(method, e, hasKey) {
  if (e.code === "idempotency_mismatch") return false;
  if (e.status === 429) return true;
  if (method === "GET") return isTransient(e);
  if (method === "POST" && hasKey) {
    return isTransient(e) || (e.status === 409 && e.code === "in_progress");
  }
  return false;
}

async function once(base, key, method, path, body, idempotencyKey) {
  const headers = {
    Authorization: `Bearer ${key}`,
    Accept: "application/json",
    "User-Agent": `nocthost-action/${VERSION}`,
    "X-NoctHost-Client": `github-action/${VERSION}`,
  };
  if (body) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(process.env.NOCTHOST_REQUEST_TIMEOUT_MS) || REQUEST_TIMEOUT_MS);
  let res, text;
  try {
    res = await fetch(base.replace(/\/+$/, "") + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    text = await res.text();
  } catch (cause) {
    const err = new Error(
      `${method} ${path} -> ${ctrl.signal.aborted ? "timed out" : `network error: ${cause && cause.message}`}`,
    );
    err.status = 0;
    err.code = ctrl.signal.aborted ? "timeout" : "network_error";
    throw err;
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const msg = errorText(json, text);
    const err = new Error(`${method} ${path} -> ${res.status}: ${msg}`);
    err.status = res.status;
    err.code = json && typeof json.code === "string" ? json.code : undefined;
    err.apiMessage = msg;
    err.details = json && json.details;
    err.requestId = res.headers.get("x-request-id") || undefined;
    err.retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    err.body = json || text;
    throw err;
  }
  return json;
}

/**
 * Call the API. opts.idempotencyKey makes a POST safe to retry (the same key is
 * sent on every attempt). opts.retries caps extra attempts (default 5; 0 = none).
 */
async function api(base, key, method, path, body, opts = {}) {
  const retries = opts.retries === undefined ? 5 : opts.retries;
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(base, key, method, path, body, opts.idempotencyKey);
    } catch (e) {
      if (attempt >= retries || !shouldRetry(method, e, Boolean(opts.idempotencyKey))) throw e;
      const wait = e.retryAfter !== undefined ? e.retryAfter : backoffMs(attempt);
      info(`${e.message}; retrying in ${Math.round(wait / 100) / 10}s`);
      await sleep(wait);
    }
  }
}

// Printable ASCII, no spaces, at most 255 chars.
function validIdempotencyKey(k) {
  return typeof k === "string" && k.length > 0 && k.length <= 255 && /^[\x21-\x7e]+$/.test(k);
}

const FAIL_STATUSES = {
  ERROR: "ended in status ERROR",
  DESTROYING: "is being destroyed",
  DESTROYED: "was destroyed",
  ARCHIVED: "was archived",
  SUSPENDED: "is SUSPENDED (the account balance ran out); top up and start it from the dashboard",
  STOPPED: "is STOPPED and will not start on its own; start it from the dashboard",
};

/**
 * Where to SSH. Public IPv4 first (port = directPort, 22 by default), then the
 * NoctHost Cloud NAT port on the node's shared IPv4, then IPv6.
 */
function sshTarget(server, directPort = 22) {
  if (!server) return null;
  if (server.ipv4) return { host: server.ipv4, port: directPort, kind: "ipv4" };
  const nat = server.nat;
  const natHost = nat && (nat.ipv4 || nat.host);
  const natPort = nat && Number(nat.sshPort);
  if (natHost && Number.isInteger(natPort) && natPort > 0 && natPort < 65536) {
    return { host: natHost, port: natPort, kind: "nat" };
  }
  if (server.ipv6) return { host: server.ipv6, port: directPort, kind: "ipv6" };
  return null;
}

function sshCommand(target, user = "root") {
  if (!target) return "";
  return target.port === 22 ? `ssh ${user}@${target.host}` : `ssh -p ${target.port} ${user}@${target.host}`;
}

function parseBool(v, name) {
  if (v === "") return undefined;
  const s = String(v).toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function parseTags(v) {
  if (!v) return [];
  return v
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function portOpen(host, port, ms = 4000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

module.exports = {
  VERSION,
  DEFAULT_API_URL,
  parseRetryAfter,
  backoffMs,
  errorText,
  isTransient,
  shouldRetry,
  validIdempotencyKey,
  FAIL_STATUSES,
  sshTarget,
  sshCommand,
  parseBool,
  parseTags,
  input,
  setOutput,
  saveState,
  getState,
  mask,
  info,
  fail,
  makePassword,
  api,
  portOpen,
  sleep,
};
