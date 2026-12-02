import { createWriteStream, existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { officePackageNotices } from "./office-package-notices.mjs";
import { distributionURL, engineDistributions, engineVersion } from "../packages/office/engine-distribution.mjs";
import { verifyArchive } from "../packages/office/engine.mjs";

const target = process.argv[2];
const profile = process.argv[3];
if (!target || !["debug", "release"].includes(profile) || process.version !== "v24.18.0") {
  throw new Error("Office 构建需要个人构建目录、构建配置与 Node 24.18.0");
}
const dist = engineDistributions[`${process.platform}-${process.arch}`];
if (!dist) throw new Error("当前构建平台缺少办公引擎介质");

const source = fileURLToPath(new URL("../packages/office/", import.meta.url));
const paths = await readdir(source, { withFileTypes: true });
const files = paths.filter(entry => entry.isFile()).map(entry => entry.name).sort();
const identity = createHash("sha256");
for (const name of files) identity.update(name).update("\0").update(await readFile(join(source, name)));
const sourceDigest = identity.digest("hex");
const sidecarRoot = join(target, "sidecar", profile);
const office = join(sidecarRoot, "office-runtime");
const media = join(target, "office-media");
const archive = join(media, dist.name);
await mkdir(media, { recursive: true });
if (!existsSync(archive)) {
  const download = await mkdtemp(join(media, ".download-"));
  try {
    const candidate = join(download, dist.name);
    const response = await fetch(distributionURL(dist), { signal: AbortSignal.timeout(12 * 60 * 1000) });
    if (!response.ok || !response.body) throw new Error(`获取 LibreOffice 官方发行文件失败 ${response.status}`);
    await pipeline(response.body, createWriteStream(candidate, { flags: "wx" }));
    await verifyArchive(candidate, dist);
    await rename(candidate, archive);
  } finally {
    await rm(download, { recursive: true, force: true });
  }
}
await verifyArchive(archive, dist);

await mkdir(sidecarRoot, { recursive: true });
const staging = await mkdtemp(join(sidecarRoot, ".office-stage-"));
try {
  for (const name of files) await copyFile(join(source, name), join(staging, name));
  const npm = process.platform === "win32"
    ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
    : resolve(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  execFileSync(process.execPath, [
    npm, "ci", "--ignore-scripts", "--no-bin-links", "--omit=dev", "--workspaces=false", "--no-audit", "--no-fund",
  ], { cwd: staging, stdio: "inherit" });
  const lock = JSON.parse(await readFile(join(staging, "package-lock.json"), "utf8"));
  const packages = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key) continue;
    const path = join(staging, key);
    const meta = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
    const names = (await readdir(path)).filter(name => /^(licen[sc]e|copying|notice|unlicense|readme)/i.test(name));
    const upstream = meta.name === "buffers" && meta.version === "0.1.1"
      ? "https://github.com/bitpay/node-buffers/commit/1b745ee35d33eb166e15ef1866073a07c6d7de87" : null;
    const license = entry.license ?? meta.license ?? (upstream ? "MIT/X11" : null);
    if (!license || !entry.integrity) throw new Error(`Office 依赖缺少许可或来源摘要 ${key}`);
    const statements = await officePackageNotices(staging, key, meta, names, upstream);
    packages.push({
      name: meta.name, version: meta.version, license, archive: entry.resolved, integrity: entry.integrity,
      ...statements, distributionLicense: license === "(MIT OR GPL-3.0-or-later)" ? "MIT" : license,
    });
  }
  await copyFile(new URL("../assets/office-text-edit.mjs", import.meta.url), join(staging, "office-text-edit.mjs"));
  await mkdir(join(staging, "engine"));
  await cp(archive, join(staging, "engine", dist.name));
  await writeFile(join(staging, "third-party.json"), JSON.stringify({
    sourceDigest, packages,
    libreOffice: { ...dist, version: engineVersion, url: distributionURL(dist),
      sources: "https://download.documentfoundation.org/libreoffice/src/26.2.7/",
      license: "MPL-2.0 及发行版各组件许可。原版介质保留 LICENSE 和 NOTICE。" },
  }, null, 2));
  const old = staging + "-previous";
  const hadOffice = existsSync(office);
  if (hadOffice) await rename(office, old);
  try {
    await rename(staging, office);
  } catch (error) {
    if (hadOffice) await rename(old, office);
    throw error;
  }
  if (hadOffice) await rm(old, { recursive: true });
} finally {
  await rm(staging, { recursive: true, force: true });
}
