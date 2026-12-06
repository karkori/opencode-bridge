import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  createPinnedTlsFetch,
  loadCaPemFile,
  verifyTlsCertificatePin,
} from "../../src/discovery.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSelfSignedCertificate(dir: string): {
  readonly key: Buffer;
  readonly cert: Buffer;
  readonly certPem: string;
  readonly fingerprint256: string;
} {
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  ]);
  const cert = readFileSync(certPath);
  return {
    key: readFileSync(keyPath),
    cert,
    certPem: cert.toString("utf8"),
    fingerprint256: new X509Certificate(cert).fingerprint256,
  };
}

async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("ephemeral TLS server did not expose a TCP port");
  }
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) {
        rejectClose(error);
        return;
      }
      resolveClose();
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 14 TLS pinning with a corporate CA file", () => {
  it("verifies a self-signed certificate supplied via ca and matching the pin", async () => {
    const material = createSelfSignedCertificate(makeTempDir("ocb-ca-ok-"));
    const server = createServer({ key: material.key, cert: material.cert }, (socket) => {
      socket.end();
    });
    const port = await listenOnLoopback(server);
    try {
      await expect(
        verifyTlsCertificatePin(`https://127.0.0.1:${port}`, material.fingerprint256, {
          ca: material.certPem,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await closeServer(server);
    }
  });

  it("rejects a mismatched pin even when the self-signed certificate is trusted via ca", async () => {
    const material = createSelfSignedCertificate(makeTempDir("ocb-ca-mismatch-"));
    const server = createServer({ key: material.key, cert: material.cert }, (socket) => {
      socket.end();
    });
    const port = await listenOnLoopback(server);
    try {
      await expect(
        verifyTlsCertificatePin(`https://127.0.0.1:${port}`, "0".repeat(64), {
          ca: material.certPem,
        }),
      ).rejects.toThrow(/fingerprint mismatch/i);
    } finally {
      await closeServer(server);
    }
  });

  it("loadCaPemFile accepts a PEM bundle and rejects non-certificate files", async () => {
    const dir = makeTempDir("ocb-ca-file-");
    const material = createSelfSignedCertificate(dir);
    const pemPath = path.join(dir, "corp-ca.pem");
    const invalidPath = path.join(dir, "corp-ca.txt");
    writeFileSync(pemPath, material.certPem, "utf8");
    writeFileSync(invalidPath, "this is not a certificate\n", "utf8");

    await expect(loadCaPemFile(pemPath)).resolves.toContain("-----BEGIN CERTIFICATE-----");
    await expect(loadCaPemFile(invalidPath)).rejects.toThrow(/PEM certificate/i);
  });

  it("parses OPENCODE_REMOTE_CA_FILE and ignores blank values", () => {
    expect(loadConfig({ OPENCODE_REMOTE_CA_FILE: "/etc/ssl/corp-ca.pem" }).remoteCaFile).toBe(
      "/etc/ssl/corp-ca.pem",
    );
    expect(loadConfig({ OPENCODE_REMOTE_CA_FILE: "   " }).remoteCaFile).toBeUndefined();
    expect(loadConfig({}).remoteCaFile).toBeUndefined();
  });

  it("createPinnedTlsFetch verifies once per host:port before delegating to baseFetch", async () => {
    const order: string[] = [];
    const ca = "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----";
    const verifyPin = vi.fn<typeof verifyTlsCertificatePin>(() => {
      order.push("verify");
      return Promise.resolve();
    });
    const baseFetch = vi.fn<typeof globalThis.fetch>(() => {
      order.push("fetch");
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    const pinnedFetch = createPinnedTlsFetch({
      expectedSha256: "a".repeat(64),
      ca,
      baseFetch,
      verifyPin,
    });

    const first = await pinnedFetch("https://corp.example.test:8443/api/info");
    const second = await pinnedFetch(new URL("https://corp.example.test:8443/api/event"));
    const third = await pinnedFetch("https://corp.example.test:9443/api/info");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
    expect(order).toEqual(["verify", "fetch", "fetch", "verify", "fetch"]);
    expect(verifyPin).toHaveBeenNthCalledWith(
      1,
      "https://corp.example.test:8443/api/info",
      "a".repeat(64),
      { ca },
    );
    expect(verifyPin).toHaveBeenNthCalledWith(
      2,
      "https://corp.example.test:9443/api/info",
      "a".repeat(64),
      { ca },
    );
    expect(baseFetch).toHaveBeenCalledTimes(3);
  });

  it("createPinnedTlsFetch blocks baseFetch when pin verification fails", async () => {
    const baseFetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(new Response("unexpected", { status: 200 })),
    );
    const verifyPin = vi.fn<typeof verifyTlsCertificatePin>(() =>
      Promise.reject(new Error("certificate fingerprint mismatch")),
    );
    const pinnedFetch = createPinnedTlsFetch({
      expectedSha256: "b".repeat(64),
      baseFetch,
      verifyPin,
    });

    await expect(pinnedFetch("https://corp.example.test/api/info")).rejects.toThrow(
      /fingerprint mismatch/i,
    );
    expect(baseFetch).not.toHaveBeenCalled();
  });
});
