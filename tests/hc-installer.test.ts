import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const INSTALLER = resolve(REPO_ROOT, "deploy/install-ubuntu.sh");
const CADDY_TMPL = resolve(REPO_ROOT, "deploy/Caddyfile.tmpl");
const ATLAS_UNIT_TMPL = resolve(REPO_ROOT, "deploy/systemd/atlas.service.tmpl");
const PEER_UNIT_TMPL = resolve(
  REPO_ROOT,
  "deploy/systemd/atlas-peer.service.tmpl",
);
const FLEET_README = resolve(REPO_ROOT, "deploy/README-FLEET.md");
const SAMPLE_UPLINKS = resolve(
  REPO_ROOT,
  "apps/android/native/config/public-uplinks.example.json",
);

const VALID_NPUB =
  "npub1zv3qmj7xz7znehyqwzpc26fcjxtcf7tpxeevxx93ymgm6kw7gjpqp9npvh";
const VALID_NSEC =
  "nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq9v4e2c";
const VALID_HEX_KEY =
  "1111111122222222333333334444444455555555666666667777777788888888";

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runInstaller(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
  stdinText?: string,
): Promise<RunResult> {
  const cleanEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    LANG: "C",
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  const proc = Bun.spawn(["bash", INSTALLER, ...args], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    stdin:
      stdinText !== undefined
        ? new Response(stdinText).body!
        : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function extractRenderedFile(stdout: string, path: string): string {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `=== BEGIN FILE: ${escaped} \\([^\\n]*\\) ===\\n([\\s\\S]*?)\\n=== END FILE: ${escaped} ===`,
  );
  const match = re.exec(stdout);
  if (!match) {
    throw new Error(`Missing rendered section for ${path} in dry-run output`);
  }
  return match[1]!;
}

function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  }
  return out;
}

describe("bare-metal Ubuntu/Debian installer & templates", () => {
  test("installer script is executable, passes bash -n, and templates exist", async () => {
    const st = await stat(INSTALLER);
    expect((st.mode & 0o111) !== 0).toBe(true);

    const syntax = Bun.spawn(["bash", "-n", INSTALLER], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(syntax.stderr).text();
    expect(await syntax.exited).toBe(0);
    expect(stderr).toBe("");

    for (const p of [CADDY_TMPL, ATLAS_UNIT_TMPL, PEER_UNIT_TMPL, FLEET_README]) {
      expect(await Bun.file(p).exists()).toBe(true);
    }

    const script = await Bun.file(INSTALLER).text();
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain("chmod 0600");
    expect(script).toContain("install -d -m 0700");
    expect(script).toContain("umask 0077");
    expect(script).toContain("openssl rand -hex 32");
    expect(script).toContain("dl.cloudsmith.io/public/caddy/stable");
    expect(script).toContain("display-tiles");
    expect(script).toContain("source-store");
    expect(script).toContain("transport-partitioned");
    expect(script).toContain("world-select");
    expect(script).toContain("atlas-peer");
    expect(script).toContain("build:wasm");
    expect(script).toContain("build:host");
    expect(script).toContain("build:client");
    // Non-AVX2 / non-SSE4.2 x86_64 VPS CPUs (e.g. QEMU Virtual CPU) must use compatible Bun baseline build
    expect(script).toContain("x64-baseline");
    expect(script).toContain("avx2");
    expect(script).toContain("sse4_2");
    expect(script).toContain("ATLAS_BUN_LEGACY_SSE_VERSION");
    // sudo -> run_as_atlas must never leak HOME=/root into bun install or wasm-pack
    expect(script).toContain('HOME="$ATLAS_DATA_DIR"');
    expect(script).toContain("BUN_INSTALL_CACHE_DIR=");
    expect(script).toContain("XDG_CACHE_HOME=");
    // Idempotent non-interactive upgrades must preserve existing /host UI profile & uplinks edits
    expect(script).toContain(
      'if (( ASSUME_YES == 1 && PROFILE_EXPLICIT == 0 )) && [[ -s "${ATLAS_DATA_DIR}/server-profile.json" ]]; then',
    );
    expect(script).toContain(
      'if (( ASSUME_YES == 1 && UPLINKS_EXPLICIT == 0 )) && [[ -s "${ATLAS_DATA_DIR}/fips/uplinks.json" ]]; then',
    );
  });

  test("dry-run cloud-init / GCP mode with public domain, Caddy Auto-HTTPS, and FIPS uplinks", async () => {
    const res = await runInstaller(
      ["--dry-run", "--yes"],
      {
        ATLAS_SERVER_NAME: 'Atlas "Global" \\ Node',
        ATLAS_SERVER_DESCRIPTION: "Global z0-16 geometry builder & kind:30065 host",
        ATLAS_SERVER_IMAGE: "https://global.example.com/avatar.png",
        ATLAS_SERVER_REGION: "europe-west3",
        ATLAS_PUBLIC_DOMAIN: "HTTPS://Global.Example.com/",
        ATLAS_TLS_EMAIL: "ops@example.com",
        ATLAS_FIPS_UPLINKS: `${VALID_NPUB}@udp://65.109.48.91:51820`,
        ATLAS_SKIP_BUILD: "1",
      },
    );

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("caddy_enabled=yes");
    expect(res.stdout).toContain("public_domain=global.example.com");
    expect(res.stdout).toContain("skip_build=1");
    expect(res.stdout).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);

    // 1. server.env
    const serverEnvRaw = extractRenderedFile(res.stdout, "/var/lib/atlas/server.env");
    const env = parseEnvFile(serverEnvRaw);
    expect(env.ATLAS_FIPS_MODE).toBe("sidecar");
    expect(env.ATLAS_DATA_DIR).toBe("/var/lib/atlas");
    expect(env.ATLAS_PORT).toBe("3100");
    expect(env.PORT).toBe("3100");
    expect(env.ATLAS_BIND).toBe("127.0.0.1");
    expect(env.HOST).toBe("127.0.0.1");
    expect(env.ATLAS_PUBLIC_URL).toBe("https://global.example.com");
    expect(env.ATLAS_HTTP_DELIVERY).toBe("1");
    expect(env.ATLAS_EMBED_CLIENT).toBe("1");
    expect(env.ATLAS_ADMIN_ORIGINS).toBe("https://global.example.com");
    expect(env.ATLAS_ADMIN_SUBNETS).toBe("127.0.0.1/32,::1/128");
    expect(env.ATLAS_ADMIN_TOKEN).toMatch(/^[a-f0-9]{64}$/);
    expect(env.ATLAS_PEER_BIN).toBe("/opt/atlas/bin/atlas-peer");
    expect(res.stdout).toContain(
      "=== BEGIN FILE: /var/lib/atlas/server.env (mode 0600, owner atlas:atlas) ===",
    );

    // 2. server-profile.json (including JSON escaping of quotes & backslashes)
    const profile = JSON.parse(
      extractRenderedFile(res.stdout, "/var/lib/atlas/server-profile.json"),
    ) as Record<string, string>;
    expect(profile.name).toBe('Atlas "Global" \\ Node');
    expect(profile.description).toBe(
      "Global z0-16 geometry builder & kind:30065 host",
    );
    expect(profile.image).toBe("https://global.example.com/avatar.png");
    expect(profile.website).toBe("https://global.example.com");
    expect(profile.region).toBe("europe-west3");
    expect(profile.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    // 3. uplinks.json matches native atlas-peer schema
    const uplinks = JSON.parse(
      extractRenderedFile(res.stdout, "/var/lib/atlas/fips/uplinks.json"),
    ) as { peers: Array<{ peer: string; transport: string; address: string }> };
    expect(uplinks.peers).toEqual([
      {
        peer: VALID_NPUB,
        transport: "udp",
        address: "65.109.48.91:51820",
      },
    ]);

    // 4. atlas.service hardening & runtime config
    const atlasUnit = extractRenderedFile(
      res.stdout,
      "/etc/systemd/system/atlas.service",
    );
    expect(atlasUnit).toContain("User=atlas");
    expect(atlasUnit).toContain("Group=atlas");
    expect(atlasUnit).toContain("WorkingDirectory=/opt/atlas");
    expect(atlasUnit).toContain("EnvironmentFile=/var/lib/atlas/server.env");
    expect(atlasUnit).toContain("ExecStart=/opt/atlas/bin/bun apps/server/index.ts");
    expect(atlasUnit).toContain("NoNewPrivileges=yes");
    expect(atlasUnit).toContain("ProtectSystem=strict");
    expect(atlasUnit).toContain("ReadWritePaths=/var/lib/atlas");
    expect(atlasUnit).toContain("PrivateTmp=yes");
    expect(atlasUnit).toContain("Restart=on-failure");
    expect(atlasUnit).toContain("LimitNOFILE=65536");
    expect(atlasUnit).toContain("MemoryHigh=80%");
    expect(atlasUnit).not.toContain("MemoryDenyWriteExecute=yes");

    // 5. atlas-peer.service exact CLI flags & hardening
    const peerUnit = extractRenderedFile(
      res.stdout,
      "/etc/systemd/system/atlas-peer.service",
    );
    expect(peerUnit).toContain("User=atlas");
    expect(peerUnit).toContain(
      "ExecStart=/opt/atlas/bin/atlas-peer serve udp 0.0.0.0:42132 0.0.0.0:42132 /var/lib/atlas/fips",
    );
    expect(peerUnit).toContain("--identity-key /var/lib/atlas/identity.key");
    expect(peerUnit).toContain("--host-data /var/lib/atlas");
    expect(peerUnit).toContain("--rpc-upstream http://127.0.0.1:3100");
    expect(peerUnit).toContain("--status-file /var/lib/atlas/fips/native-status.json");
    expect(peerUnit).toContain("--server-profile /var/lib/atlas/server-profile.json");
    expect(peerUnit).toContain("--uplinks /var/lib/atlas/fips/uplinks.json");
    expect(peerUnit).toContain("ExecReload=/bin/kill -HUP $MAINPID");
    expect(peerUnit).toContain("NoNewPrivileges=yes");
    expect(peerUnit).toContain("ProtectSystem=strict");
    expect(peerUnit).toContain("ReadWritePaths=/var/lib/atlas/fips");
    expect(peerUnit).toContain("PrivateTmp=yes");
    expect(peerUnit).toContain("MemoryDenyWriteExecute=yes");
    expect(peerUnit).toContain("Restart=on-failure");
    expect(peerUnit).toContain("LimitNOFILE=65536");
    expect(peerUnit).toContain("MemoryHigh=1G");

    // 6. Caddyfile auto-HTTPS, reverse_proxy, byte-range & CORS directives
    const caddyfile = extractRenderedFile(res.stdout, "/etc/caddy/Caddyfile");
    expect(caddyfile).toContain("email ops@example.com");
    expect(caddyfile).toContain("global.example.com {");
    expect(caddyfile).toContain("reverse_proxy 127.0.0.1:3100");
    expect(caddyfile).toContain("flush_interval -1");
    expect(caddyfile).toContain("not path *.atlas");
    expect(caddyfile).toContain("not header Range *");
    expect(caddyfile).toContain('?Accept-Ranges "bytes"');
    expect(caddyfile).toContain('?Access-Control-Allow-Origin "*"');
    expect(caddyfile).toContain("Content-Range");
    expect(caddyfile).toContain("Accept-Ranges");
    expect(caddyfile).toContain("Range, If-Match, If-Range");

    // 7. Firewall hints & summary box
    expect(res.stdout).toContain("sudo ufw allow 80/tcp");
    expect(res.stdout).toContain("sudo ufw allow 443/tcp");
    expect(res.stdout).toContain("sudo ufw allow 42132/udp");
    expect(res.stdout).toContain("gcloud compute firewall-rules create atlas-https");
    expect(res.stdout).toContain("https://global.example.com/host");
    expect(res.stdout).toContain("https://global.example.com/");
    expect(res.stdout).toContain("NEVER run the same");
  });

  test("dry-run non-interactive mode without domain (FIPS / LAN-only skips Caddy)", async () => {
    const res = await runInstaller(["--dry-run", "--yes"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("caddy_enabled=no");
    expect(res.stdout).toContain("=== CADDY SKIPPED ===");
    expect(res.stdout).not.toContain("=== BEGIN FILE: /etc/caddy/Caddyfile");

    const serverEnvRaw = extractRenderedFile(
      res.stdout,
      "/var/lib/atlas/server.env",
    );
    const env = parseEnvFile(serverEnvRaw);
    expect(env.ATLAS_FIPS_MODE).toBe("sidecar");
    expect(env.ATLAS_BIND).toBe("0.0.0.0");
    expect(env.HOST).toBe("0.0.0.0");
    expect(env.ATLAS_PUBLIC_URL).toBeUndefined();
    expect(serverEnvRaw).not.toContain("ATLAS_PUBLIC_URL=");
    expect(env.ATLAS_HTTP_DELIVERY).toBe("0");
    expect(env.ATLAS_ADMIN_ORIGINS).toBeUndefined();
    expect(env.ATLAS_ADMIN_SUBNETS).toBeUndefined();
    expect(env.ATLAS_ADMIN_TOKEN).toMatch(/^[a-f0-9]{64}$/);

    const uplinks = JSON.parse(
      extractRenderedFile(res.stdout, "/var/lib/atlas/fips/uplinks.json"),
    ) as { peers: unknown[] };
    expect(uplinks.peers).toEqual([]);
    expect(res.stdout).not.toContain("sudo ufw allow 443/tcp");
    expect(res.stdout).toContain("sudo ufw allow 42132/udp");
  });

  test("dry-run interactive defaults mode accepts blank Enter answers cleanly", async () => {
    const res = await runInstaller(["--dry-run"], {}, "\n\n\n\n\n\n\n");
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("1/7 Server Name");
    expect(res.stderr).toContain("4/7 Public Domain");
    expect(res.stderr).toContain("5/7 Identity Key");
    expect(res.stderr).toContain("7/7 Persistent Storage Directory");

    const profile = JSON.parse(
      extractRenderedFile(res.stdout, "/var/lib/atlas/server-profile.json"),
    ) as Record<string, string>;
    expect(profile.name).toContain("Atlas Node");
    expect(profile.description).toBe("Self-hosted Atlas v4 map server");
    expect(res.stdout).toContain("caddy_enabled=no");
    expect(res.stdout).toContain("source=generate, format=64-hex");
  });

  test("dry-run interactive mode with custom domain and imported nsec redacts secret", async () => {
    const answers = [
      "Vienna Mirror",
      "Alpine & Danube mirror",
      "https://eu.example.org/logo.png",
      "eu.example.org",
      "2",
      VALID_NSEC,
      SAMPLE_UPLINKS,
      "/srv/atlas-data",
    ].join("\n") + "\n";

    const res = await runInstaller(["--dry-run"], {}, answers);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("source=import, format=nsec");
    expect(res.stdout).toContain(
      "=== BEGIN FILE: /srv/atlas-data/identity.key (mode 0600, owner atlas:atlas) ===",
    );
    // Secret nsec must NEVER be echoed into dry-run output
    expect(res.stdout).not.toContain(VALID_NSEC);

    const profile = JSON.parse(
      extractRenderedFile(res.stdout, "/srv/atlas-data/server-profile.json"),
    ) as Record<string, string>;
    expect(profile.name).toBe("Vienna Mirror");
    expect(profile.website).toBe("https://eu.example.org");

    const uplinks = JSON.parse(
      extractRenderedFile(res.stdout, "/srv/atlas-data/fips/uplinks.json"),
    ) as { peers: Array<{ peer: string; transport: string; address: string }> };
    expect(uplinks.peers.length).toBe(1);
    expect(uplinks.peers[0]!.peer).toBe(VALID_NPUB);

    const peerUnit = extractRenderedFile(
      res.stdout,
      "/etc/systemd/system/atlas-peer.service",
    );
    expect(peerUnit).toContain("--identity-key /srv/atlas-data/identity.key");
    expect(peerUnit).toContain("--host-data /srv/atlas-data");
    expect(peerUnit).toContain(
      "--status-file /srv/atlas-data/fips/native-status.json",
    );
    expect(peerUnit).toContain(
      "--server-profile /srv/atlas-data/server-profile.json",
    );
    expect(peerUnit).toContain("ReadWritePaths=/srv/atlas-data/fips");
  });

  test("dry-run accepts 64-hex identity key and custom install-dir/port via CLI flags", async () => {
    const customToken = "a".repeat(32);
    const res = await runInstaller(
      [
        "--dry-run",
        "--yes",
        "--domain",
        "maps.example.net",
        "--data-dir=/srv/atlas/var",
        "--install-dir=/srv/atlas/opt",
        "--port=4100",
      ],
      {
        ATLAS_SERVER_NSEC: VALID_HEX_KEY,
        ATLAS_ADMIN_TOKEN: customToken,
      },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("source=import, format=64-hex");
    expect(res.stdout).not.toContain(VALID_HEX_KEY);

    const env = parseEnvFile(
      extractRenderedFile(res.stdout, "/srv/atlas/var/server.env"),
    );
    expect(env.ATLAS_PORT).toBe("4100");
    expect(env.PORT).toBe("4100");
    expect(env.ATLAS_ADMIN_TOKEN).toBe(customToken);
    expect(env.ATLAS_PEER_BIN).toBe("/srv/atlas/opt/bin/atlas-peer");

    const atlasUnit = extractRenderedFile(
      res.stdout,
      "/etc/systemd/system/atlas.service",
    );
    expect(atlasUnit).toContain("WorkingDirectory=/srv/atlas/opt");
    expect(atlasUnit).toContain("ExecStart=/srv/atlas/opt/bin/bun apps/server/index.ts");
    expect(atlasUnit).toContain("ReadWritePaths=/srv/atlas/var");

    const peerUnit = extractRenderedFile(
      res.stdout,
      "/etc/systemd/system/atlas-peer.service",
    );
    expect(peerUnit).toContain("--rpc-upstream http://127.0.0.1:4100");

    const caddyfile = extractRenderedFile(res.stdout, "/etc/caddy/Caddyfile");
    expect(caddyfile).toContain("maps.example.net {");
    expect(caddyfile).toContain("reverse_proxy 127.0.0.1:4100");
  });

  test("rejects malformed domains, keys, paths, ports, tokens, and hostname uplinks", async () => {
    const badCases: Array<{
      label: string;
      args?: string[];
      env?: Record<string, string>;
    }> = [
      { label: "bad domain", env: { ATLAS_PUBLIC_DOMAIN: "not a domain" } },
      { label: "single-label domain", env: { ATLAS_PUBLIC_DOMAIN: "localhost" } },
      { label: "domain with path", env: { ATLAS_PUBLIC_DOMAIN: "a.example.com/path" } },
      { label: "bad nsec", env: { ATLAS_SERVER_NSEC: "nsec1short" } },
      { label: "all-zero hex key", env: { ATLAS_SERVER_NSEC: "0".repeat(64) } },
      { label: "relative data dir", env: { ATLAS_DATA_DIR: "var/lib/atlas" } },
      { label: "traversal data dir", env: { ATLAS_DATA_DIR: "/var/lib/../etc" } },
      { label: "root data dir", env: { ATLAS_DATA_DIR: "/" } },
      { label: "privileged port", env: { ATLAS_PORT: "80" } },
      { label: "short admin token", env: { ATLAS_ADMIN_TOKEN: "too-short" } },
      {
        label: "hostname in FIPS uplink",
        env: { ATLAS_FIPS_UPLINKS: `${VALID_NPUB}@udp://entry.example.com:51820` },
      },
      {
        label: "admin origins without subnets",
        env: { ATLAS_ADMIN_ORIGINS: "https://eu.example.com" },
      },
      { label: "unknown flag", args: ["--unknown-flag"] },
    ];

    for (const c of badCases) {
      const res = await runInstaller(
        ["--dry-run", "--yes", ...(c.args ?? [])],
        c.env ?? {},
      );
      expect(res.code, `expected non-zero exit for ${c.label}`).not.toBe(0);
    }
  });

  test("auto caddy mode preserves existing multi-site Caddyfile (append + idempotent upsert) and supports shared-VPS flags", async () => {
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(resolve(tmpdir(), "atlas-caddy-test-"));
    try {
      const existingCaddy = resolve(dir, "Caddyfile");
      const original = [
        "{",
        "    email schlauskwab@proton.me",
        "}",
        "",
        "earthly.city, www.earthly.city {",
        "    reverse_proxy 127.0.0.1:3000",
        "}",
        "",
        "relay.earthly.city {",
        "    reverse_proxy 127.0.0.1:3334",
        "}",
        "",
        "# BEGIN earthly-map-plugin",
        "maps.earthly.city {",
        "    reverse_proxy 127.0.0.1:3337",
        "}",
        "# END earthly-map-plugin",
        "",
      ].join("\n");
      await writeFile(existingCaddy, original, "utf8");

      const res = await runInstaller(
        [
          "--dry-run",
          "--yes",
          "--domain",
          "atlas.earthly.city",
          "--tls-email",
          "ops@earthly.city",
          "--caddyfile",
          existingCaddy,
          "--fips-visible",
          "159.198.47.154:42132",
          "--prune-build-cache",
        ],
        {
          ATLAS_MEMORY_HIGH: "3G",
          ATLAS_COMPILER_WORKERS: "3",
        },
      );
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain("caddy_mode=append");
      expect(res.stdout).toContain("prune_build_cache=1");

      const merged = extractRenderedFile(res.stdout, existingCaddy);
      // Existing sites preserved verbatim
      expect(merged).toContain("earthly.city, www.earthly.city {");
      expect(merged).toContain("relay.earthly.city {");
      expect(merged).toContain("maps.earthly.city {");
      // Global email block NOT duplicated
      expect(merged).toContain("email schlauskwab@proton.me");
      expect(merged).not.toContain("email ops@earthly.city");
      // Atlas site block cleanly marked
      expect(merged).toContain("# BEGIN atlas (atlas.earthly.city)");
      expect(merged).toContain("atlas.earthly.city {");
      expect(merged).toContain("reverse_proxy 127.0.0.1:3100");
      expect(merged).toContain("# END atlas (atlas.earthly.city)");

      // Idempotent re-run replaces existing marker block in-place (no duplicates)
      await writeFile(existingCaddy, merged + "\n", "utf8");
      const res2 = await runInstaller([
        "--dry-run",
        "--yes",
        "--domain",
        "atlas.earthly.city",
        "--port",
        "3105",
        "--caddyfile",
        existingCaddy,
      ]);
      expect(res2.code, res2.stderr).toBe(0);
      const merged2 = extractRenderedFile(res2.stdout, existingCaddy);
      expect(
        merged2.match(/# BEGIN atlas \(atlas\.earthly\.city\)/g)?.length,
      ).toBe(1);
      expect(merged2).toContain("reverse_proxy 127.0.0.1:3105");
      expect(merged2).not.toContain("reverse_proxy 127.0.0.1:3100");

      // Check shared-VPS env + peer unit flags
      const env = parseEnvFile(
        extractRenderedFile(res.stdout, "/var/lib/atlas/server.env"),
      );
      expect(env.ATLAS_COMPILER_WORKERS).toBe("3");
      const peerUnit = extractRenderedFile(
        res.stdout,
        "/etc/systemd/system/atlas-peer.service",
      );
      expect(peerUnit).toContain("0.0.0.0:42132 159.198.47.154:42132");
      const atlasUnit = extractRenderedFile(
        res.stdout,
        "/etc/systemd/system/atlas.service",
      );
      expect(atlasUnit).toContain("MemoryHigh=3G");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fleet runbook covers 3-server topology, firewalls, key safety, and kind:30065 mirroring without Docker", async () => {
    const md = await Bun.file(FLEET_README).text();
    expect(md).toContain("Home");
    expect(md).toContain("NixOS");
    expect(md).toContain("Public VPS");
    expect(md).toContain("Google Cloud");
    expect(md).toContain("gcloud compute firewall-rules create");
    expect(md).toContain("ufw allow 443/tcp");
    expect(md).toContain("ufw allow 42132/udp");
    expect(md).toContain("identity.key");
    expect(md).toContain("NEVER SHARE ONE");
    expect(md).toContain("kind:30065");
    expect(md).toContain("Merkle Delta-Sync");
    expect(md).toContain("/maps/<map-id>.atlas");
    expect(md).not.toMatch(/docker\s+(run|compose|build)/i);
  });
});
