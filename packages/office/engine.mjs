import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { access, mkdtemp, mkdir, rm, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { engineDistributions, engineVersion } from "./engine-distribution.mjs";

const exec = promisify(execFile);
export async function verifyArchive(file, dist) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const part of createReadStream(file)) {
    size += part.length;
    hash.update(part);
  }
  if (size !== dist.size || hash.digest("hex") !== dist.sha256)
    throw new Error("受管办公引擎安装介质校验未通过");
}
// macOS 直接执行只读映像内的签名程序。Windows 使用 MSI 的管理映像，不注册机器级安装。
async function windowsProgram(root) {
  const queue = [root],
    found = [];
  while (queue.length) {
    const dir = queue.pop();
    if (path.relative(root, dir).split(path.sep).length > 5) continue;
    if (path.basename(dir).toLowerCase() === "program") {
      const names = await readdir(dir);
      if (names.includes("soffice.exe") && names.includes("soffice.bin"))
        found.push(path.join(dir, "soffice.exe"));
      continue;
    }
    for (const entry of await readdir(dir, { withFileTypes: true }))
      if (entry.isDirectory() && !entry.isSymbolicLink())
        queue.push(path.join(dir, entry.name));
  }
  if (found.length !== 1) throw new Error("无法确认官方 MSI 内的唯一程序目录");
  return found[0];
}
export async function withBundledEngine(operation) {
  const dist = engineDistributions[process.platform + "-" + process.arch];
  if (!dist) throw new Error("当前平台缺少受管办公引擎");
  const archive = fileURLToPath(
    new URL("./engine/" + dist.name, import.meta.url),
  );
  await verifyArchive(archive, dist);
  // Disk Arbitration rejects mount points beneath the personal external build volume.
  // The disk image contains only the verified vendor distribution, never document data.
  const mountRoot = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const dir = await mkdtemp(path.join(mountRoot, "cilai-office-engine-"));
  let mount;
  try {
    const target = path.join(dir, "distribution");
    await mkdir(target);
    let soffice;
    if (process.platform === "darwin") {
      await exec(
        "/usr/bin/hdiutil",
        [
          "attach",
          "-readonly",
          "-nobrowse",
          "-noautoopen",
          "-mountpoint",
          target,
          archive,
        ],
        { timeout: 60000 },
      );
      mount = target;
      soffice = path.join(target, "LibreOffice.app/Contents/MacOS/soffice");
    } else {
      const installer = path.join(
        process.env.SystemRoot,
        "System32",
        "msiexec.exe",
      );
      await exec(
        installer,
        ["/a", archive, "/qn", "/norestart", "TARGETDIR=" + target],
        { timeout: 180000, windowsHide: true },
      );
      soffice = await windowsProgram(target);
    }
    await access(soffice);
    return await operation({
      soffice,
      version: "LibreOffice " + engineVersion,
    });
  } finally {
    if (mount)
      await exec("/usr/bin/hdiutil", ["detach", mount], { timeout: 30000 });
    await rm(dir, { recursive: true, force: true });
  }
}
