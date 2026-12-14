import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const arch = process.arch === "arm64" ? "arm64" : "amd64";
let agentBin = path.join(here, "bin", `nezha-agent-${arch}`);

async function ensureAgent() {
  if (existsSync(agentBin)) return true;
  const dest = "/tmp/nezha-agent";
  if (existsSync(dest)) { agentBin = dest; return true; }
  const url = `https://github.com/nezhahq/agent/releases/latest/download/nezha-agent_linux_${arch}.zip`;
  console.log("[nezha] downloading agent:", url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const { default: AdmZip } = await import("adm-zip");
  const zip = new AdmZip(buf);
  zip.extractAllTo("/tmp", true);
  agentBin = dest;
  chmodSync(agentBin, 0o755);
  console.log("[nezha] agent downloaded to", agentBin);
  return true;
}

// Keep the Prisma Compute instance from scaling to zero (best effort).
let guard = null;
try {
  const { KeepAwakeGuard } = await import("@prisma/compute");
  guard = new KeepAwakeGuard();
  console.log("[nezha] KeepAwakeGuard active");
} catch (e) {
  console.log("[nezha] KeepAwakeGuard unavailable:", e?.message ?? e);
}

let agent = null;
let agentStartedAt = null;
let restartCount = 0;

async function startAgent() {
  if (!process.env.NZ_SERVER || !process.env.NZ_CLIENT_SECRET) {
    console.log("[nezha] NZ_SERVER / NZ_CLIENT_SECRET not set, agent not started");
    return;
  }
  try {
    await ensureAgent();
  } catch (e) {
    console.log("[nezha] ensureAgent failed:", e?.message ?? e, "retrying in 10s");
    setTimeout(startAgent, 10000);
    return;
  }
  try { chmodSync(agentBin, 0o755); } catch {}
  const env = {
    ...process.env,
    NZ_UUID: process.env.NZ_UUID || "9c00f740-c297-4c40-8c5e-29eeb37736ec",
    NZ_TLS: process.env.NZ_TLS || "false",
    NZ_DISABLE_AUTO_UPDATE: "true",
    NZ_REPORT_DELAY: process.env.NZ_REPORT_DELAY || "3",
  };
  agent = spawn(agentBin, [], { cwd: "/tmp", env, stdio: ["ignore", "pipe", "pipe"] });
  agentStartedAt = new Date().toISOString();
  console.log(`[nezha] agent started pid=${agent.pid} arch=${arch}`);
  agent.stdout.on("data", (d) => process.stdout.write(`[agent] ${d}`));
  agent.stderr.on("data", (d) => process.stderr.write(`[agent] ${d}`));
  agent.on("error", (e) => console.log("[nezha] spawn error:", e.message));
  agent.on("exit", (code, signal) => {
    console.log(`[nezha] agent exited code=${code} signal=${signal}, restarting in 5s`);
    agent = null;
    restartCount += 1;
    setTimeout(startAgent, 5000);
  });
}

startAgent();

const port = Number(process.env.PORT ?? 3000);
createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    ok: true,
    service: "prisma-nezha",
    arch,
    agentRunning: Boolean(agent),
    agentStartedAt,
    restartCount,
    guardActive: Boolean(guard),
  }));
}).listen(port, "0.0.0.0", () => console.log(`[nezha] http listening on ${port}`));
