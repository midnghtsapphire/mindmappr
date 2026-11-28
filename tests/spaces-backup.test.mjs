// Checks the Spaces backup without any network or real credentials:
//  1. SigV4 signing matches AWS's published GET-object test vector.
//  2. A snapshot/restore round trip against a local fake S3 server works, only
//     PUT/GET are ever sent, and no ACL header is ever sent.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { signRequest, snapshotToSpaces, restoreFromSpaces, readConfig } from "../spaces-backup.mjs";

test("SigV4 matches the AWS documented example", () => {
  const h = signRequest({
    method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt", headers: { range: "bytes=0-9" },
    region: "us-east-1", accessKey: "AKIAIOSFODNN7EXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    now: new Date("2013-05-24T00:00:00Z"),
  });
  assert.match(h.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

test("config is off unless all four DO_SPACES_* vars exist", () => {
  assert.equal(readConfig({}), null);
  assert.equal(readConfig({ DO_SPACES_KEY: "a", DO_SPACES_SECRET: "b", DO_SPACES_BUCKET: "c" }), null);
  assert.equal(readConfig({ DO_SPACES_KEY: "a", DO_SPACES_SECRET: "b", DO_SPACES_BUCKET: "c", DO_SPACES_REGION: "sfo3" }).prefix, "mindmappr/");
});

test("snapshot then restore round trip, append-only and private", async () => {
  const store = new Map();
  const methods = new Set();
  let aclSeen = false;
  const server = http.createServer((req, res) => {
    methods.add(req.method);
    if (req.headers["x-amz-acl"]) aclSeen = true;
    const url = new URL(req.url, "http://x");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const key = decodeURIComponent(url.pathname.replace(/^\/testbucket\/?/, ""));
      if (req.method === "PUT") { store.set(key, Buffer.concat(chunks)); res.end(); return; }
      if (url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix");
        const common = new Set();
        for (const k of store.keys()) if (k.startsWith(prefix)) common.add(prefix + k.slice(prefix.length).split("/")[0] + "/");
        res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${[...common].map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join("")}</ListBucketResult>`);
        return;
      }
      if (!store.has(key)) { res.statusCode = 404; res.end("nope"); return; }
      res.end(store.get(key));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  Object.assign(process.env, {
    DO_SPACES_KEY: "k", DO_SPACES_SECRET: "s", DO_SPACES_BUCKET: "testbucket", DO_SPACES_REGION: "sfo3",
    DO_SPACES_ENDPOINT: `http://127.0.0.1:${port}`, DO_SPACES_PATH_STYLE: "1",
  });
  try {
    const src = mkdtempSync(join(tmpdir(), "mm-src-"));
    mkdirSync(join(src, "memory"));
    writeFileSync(join(src, "MEMORY.md"), "remember: Audrey likes green borders");
    writeFileSync(join(src, "memory", "2026-11-28.md"), "daily note");
    writeFileSync(join(src, "api_keys.json"), '{"secret":"must-not-upload"}');
    const dbPath = join(src, "mindmappr.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('hello');");

    const first = await snapshotToSpaces(src, db);
    assert.ok(first.id, JSON.stringify(first));
    assert.equal((await snapshotToSpaces(src, db)).skipped, "unchanged");
    assert.ok(![...store.keys()].some((k) => k.includes("api_keys")), "api_keys.json must not be uploaded");

    const dst = mkdtempSync(join(tmpdir(), "mm-dst-"));
    assert.equal(await restoreFromSpaces(dst, join(dst, "mindmappr.db")), true);
    assert.equal(readFileSync(join(dst, "MEMORY.md"), "utf8"), "remember: Audrey likes green borders");
    assert.equal(readFileSync(join(dst, "memory", "2026-11-28.md"), "utf8"), "daily note");
    assert.ok(!existsSync(join(dst, "api_keys.json")));
    const restored = new Database(join(dst, "mindmappr.db"), { readonly: true });
    assert.equal(restored.prepare("SELECT x FROM t").get().x, "hello");

    assert.deepEqual([...methods].sort(), ["GET", "PUT"], "only GET and PUT, never DELETE");
    assert.equal(aclSeen, false, "no ACL header is ever sent");
    db.close(); restored.close();
  } finally {
    server.close();
  }
});
