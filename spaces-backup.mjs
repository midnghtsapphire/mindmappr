// ══════════════════════════════════════════════════════════════════════════════
// ── DigitalOcean Spaces (S3-compatible) append-only backup of MindMappr memory ─
// ══════════════════════════════════════════════════════════════════════════════
// Interim off-container store for data/ (MEMORY.md, soul/user files, daily
// memory notes, chat sessions) and the SQLite database (long-term memory,
// connections, agents). Works with any S3-compatible endpoint.
//
// Rules this module follows:
//   * Append-only: it only issues PUT, GET and LIST. It never issues DELETE and
//     never overwrites a key (every snapshot gets its own timestamped prefix).
//   * Private: it never sends an ACL header, so objects take the bucket default.
//     Keep the bucket private ("Restrict File Listing" on, no public objects).
//   * No new dependencies: AWS Signature V4 is done with node:crypto.
//   * Off unless all four env vars exist: DO_SPACES_KEY, DO_SPACES_SECRET,
//     DO_SPACES_BUCKET, DO_SPACES_REGION. Optional: DO_SPACES_ENDPOINT
//     (default https://<region>.digitaloceanspaces.com), DO_SPACES_PREFIX
//     (default "mindmappr/"), DO_SPACES_MIN_INTERVAL_MIN (default 60),
//     DO_SPACES_PATH_STYLE=1 (for local S3 servers such as MinIO).
//   * Secrets: data/api_keys.json is never uploaded. The SQLite snapshot does
//     contain the `connections` table, so keep the bucket private and the
//     access key limited to this one bucket.
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";

const DB_FILENAME = "mindmappr.db";
const EXCLUDED_FILES = new Set(["api_keys.json"]);
const MANIFEST = "manifest.json";

const log = (m) => console.log(`[SpacesBackup] ${m}`);
const logError = (m) => console.error(`[SpacesBackup] ERROR: ${m}`);

const sha256hex = (buf) => createHash("sha256").update(buf).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const encodeKey = (key) => key.split("/").map(rfc3986).join("/");

export function readConfig(env = process.env) {
  const key = env.DO_SPACES_KEY || "";
  const secret = env.DO_SPACES_SECRET || "";
  const bucket = env.DO_SPACES_BUCKET || "";
  const region = env.DO_SPACES_REGION || "";
  if (!key || !secret || !bucket || !region) return null;
  let prefix = env.DO_SPACES_PREFIX ?? "mindmappr/";
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  if (prefix.startsWith("/")) prefix = prefix.slice(1);
  const interval = Number(env.DO_SPACES_MIN_INTERVAL_MIN);
  return {
    key, secret, bucket, region, prefix,
    endpoint: (env.DO_SPACES_ENDPOINT || `https://${region}.digitaloceanspaces.com`).replace(/\/+$/, ""),
    pathStyle: env.DO_SPACES_PATH_STYLE === "1",
    minIntervalMs: (Number.isFinite(interval) && interval > 0 ? interval : 60) * 60_000,
  };
}

export const spacesConfigured = () => readConfig() !== null;

/**
 * AWS Signature V4. Pure function so it can be checked against AWS's published
 * test vector. Returns the headers to send (including Authorization).
 */
export function signRequest({ method, host, path, query = {}, headers = {}, body = Buffer.alloc(0), region, accessKey, secretKey, service = "s3", now = new Date() }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256hex(body);
  const allHeaders = { ...headers, host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(allHeaders).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(allHeaders).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonicalQuery = Object.keys(query).sort().map((k) => `${rfc3986(k)}=${rfc3986(String(query[k]))}`).join("&");
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonicalRequest)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac("AWS4" + secretKey, dateStamp), region), service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    ...lower,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

async function s3(cfg, method, key, { query = {}, body, contentType } = {}) {
  if (method !== "PUT" && method !== "GET") throw new Error(`Spaces backup is append-only: ${method} not allowed`);
  const endpointUrl = new URL(cfg.endpoint);
  let host = endpointUrl.host;
  let path = "/" + encodeKey(key);
  if (cfg.pathStyle) path = `/${rfc3986(cfg.bucket)}${key ? "/" + encodeKey(key) : ""}`;
  else host = `${cfg.bucket}.${endpointUrl.host}`;
  const payload = body ? Buffer.from(body) : Buffer.alloc(0);
  const headers = signRequest({
    method, host, path, query, body: payload, region: cfg.region, accessKey: cfg.key, secretKey: cfg.secret,
    headers: contentType ? { "content-type": contentType } : {},
  });
  delete headers.host;
  const qs = Object.keys(query).sort().map((k) => `${rfc3986(k)}=${rfc3986(String(query[k]))}`).join("&");
  const res = await fetch(`${endpointUrl.protocol}//${host}${path}${qs ? "?" + qs : ""}`, {
    method, headers, body: method === "PUT" ? payload : undefined,
  });
  if (!res.ok) throw new Error(`Spaces ${method} ${key || "(list)"} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

async function listSnapshotIds(cfg) {
  const ids = [];
  let token;
  do {
    const query = { "list-type": "2", prefix: `${cfg.prefix}snapshots/`, delimiter: "/" };
    if (token) query["continuation-token"] = token;
    const xml = await (await s3(cfg, "GET", "", { query })).text();
    for (const m of xml.matchAll(/<CommonPrefixes><Prefix>([^<]+)<\/Prefix><\/CommonPrefixes>/g)) {
      const id = m[1].slice(`${cfg.prefix}snapshots/`.length).replace(/\/$/, "");
      if (id) ids.push(id);
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? (xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/) || [])[1] : undefined;
  } while (token);
  return ids.sort();
}

function scanDataFiles(dataDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        if (entry === DB_FILENAME || entry.endsWith("-wal") || entry.endsWith("-shm") || EXCLUDED_FILES.has(entry)) continue;
        out.push({ full, rel: relative(dataDir, full).split("\\").join("/") });
      }
    }
  };
  if (existsSync(dataDir)) walk(dataDir);
  return out;
}

let state = { lastSnapshotId: null, lastSnapshotAt: null, lastHash: "", uploads: 0, errors: 0, lastError: null, restoredFrom: null };
export function getSpacesStatus({ includeError = true } = {}) {
  const { lastError, lastHash, ...rest } = state;
  return { enabled: spacesConfigured(), ...rest, ...(includeError ? { lastError } : { hadError: !!lastError }) };
}

/**
 * Upload a point-in-time snapshot. `db` is the better-sqlite3 handle, used for
 * a consistent online backup. Skips the upload when nothing changed since the
 * last snapshot. Returns { skipped } or { id, files }.
 */
export async function snapshotToSpaces(dataDir, db, { force = false } = {}) {
  const cfg = readConfig();
  if (!cfg) return { skipped: "not-configured" };
  const tmp = join(tmpdir(), `mindmappr-snap-${process.pid}-${Date.now()}.db`);
  try {
    await db.backup(tmp);
    const dbBuf = readFileSync(tmp);
    const files = scanDataFiles(dataDir).map((f) => ({ rel: `data/${f.rel}`, buf: readFileSync(f.full) }));
    files.push({ rel: DB_FILENAME, buf: dbBuf });
    const combined = sha256hex(files.map((f) => `${f.rel}:${sha256hex(f.buf)}`).sort().join("\n"));
    if (!force && combined === state.lastHash) return { skipped: "unchanged" };
    const id = new Date().toISOString().replace(/[:.]/g, "-");
    const base = `${cfg.prefix}snapshots/${id}/`;
    for (const f of files) await s3(cfg, "PUT", base + f.rel, { body: f.buf, contentType: "application/octet-stream" });
    const manifest = { id, createdAt: new Date().toISOString(), files: files.map((f) => ({ path: f.rel, bytes: f.buf.length, sha256: sha256hex(f.buf) })) };
    // Manifest goes last: a snapshot without one is incomplete and ignored on restore.
    await s3(cfg, "PUT", base + MANIFEST, { body: JSON.stringify(manifest, null, 2), contentType: "application/json" });
    state = { ...state, lastSnapshotId: id, lastSnapshotAt: manifest.createdAt, lastHash: combined, uploads: state.uploads + 1, lastError: null };
    log(`snapshot ${id} uploaded (${files.length} files)`);
    return { id, files: files.length };
  } catch (err) {
    state = { ...state, errors: state.errors + 1, lastError: err.message };
    logError(err.message);
    return { error: err.message };
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

/**
 * Restore the newest complete snapshot into dataDir/dbPath. Call before the DB
 * is opened. Every file is checked against the manifest hash before it is
 * written. Returns true when a snapshot was restored.
 */
export async function restoreFromSpaces(dataDir, dbPath) {
  const cfg = readConfig();
  if (!cfg) return false;
  try {
    const ids = await listSnapshotIds(cfg);
    for (const id of ids.reverse()) {
      const base = `${cfg.prefix}snapshots/${id}/`;
      let manifest;
      try { manifest = JSON.parse(await (await s3(cfg, "GET", base + MANIFEST)).text()); } catch { continue; }
      const staged = [];
      for (const f of manifest.files) {
        const buf = Buffer.from(await (await s3(cfg, "GET", base + f.path)).arrayBuffer());
        if (sha256hex(buf) !== f.sha256) throw new Error(`hash mismatch for ${f.path} in snapshot ${id}`);
        staged.push({ f, buf });
      }
      for (const { f, buf } of staged) {
        const target = f.path === DB_FILENAME ? dbPath : join(dataDir, f.path.replace(/^data\//, ""));
        if (f.path.includes("..") || (f.path !== DB_FILENAME && !resolve(target).startsWith(resolve(dataDir) + "/"))) throw new Error(`unsafe path in manifest: ${f.path}`);
        mkdirSync(dirname(target), { recursive: true });
        const part = target + ".part";
        writeFileSync(part, buf);
        renameSync(part, target);
      }
      state = { ...state, restoredFrom: id, lastSnapshotId: id };
      log(`restored snapshot ${id} (${staged.length} files)`);
      return true;
    }
    log("no complete snapshot found in Spaces");
    return false;
  } catch (err) {
    state = { ...state, errors: state.errors + 1, lastError: err.message };
    logError(`restore failed: ${err.message}`);
    return false;
  }
}

let timer = null;
export function startSpacesTimer(dataDir, db) {
  const cfg = readConfig();
  if (!cfg) { log("DO_SPACES_* not set — Spaces backup disabled"); return; }
  if (timer) return;
  const tick = () => snapshotToSpaces(dataDir, db).catch((e) => logError(e.message));
  setTimeout(tick, 90_000).unref?.();
  timer = setInterval(tick, cfg.minIntervalMs);
  timer.unref?.();
  log(`enabled: bucket=${cfg.bucket} region=${cfg.region} prefix=${cfg.prefix} every ${cfg.minIntervalMs / 60000} min when data changed`);
}
export const stopSpacesTimer = () => { if (timer) clearInterval(timer); timer = null; };
