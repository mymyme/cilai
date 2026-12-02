import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const supplements = {
  "binary@0.3.0": {file: "binary-chainsaw-MIT.txt", source: "https://registry.npmjs.org/binary/0.3.0"},
  "chainsaw@0.1.0": {file: "binary-chainsaw-MIT.txt", source: "https://registry.npmjs.org/chainsaw/0.1.0"},
  "https@1.0.0": {file: "https-ISC.txt", source: "https://registry.npmjs.org/https/1.0.0"},
  "saxes@5.0.1": {file: "saxes-LICENSE.txt", source: "https://raw.githubusercontent.com/lddubeau/saxes/v5.0.1/LICENSE"},
};

export async function officePackageNotices(root, key, meta, names, buffersUpstream) {
  const notices = names.map((name) => key + "/" + name);
  const supplemental = supplements[meta.name + "@" + meta.version];
  if (supplemental) {
    const relative = "license-notices/" + supplemental.file;
    await mkdir(path.join(root, "license-notices"), { recursive: true });
    await copyFile(new URL("../packages/office-license-notices/" + supplemental.file, import.meta.url), path.join(root, relative));
    notices.push(relative);
  }
  if (buffersUpstream) notices.push("LICENSE-buffers.txt");

  for (const notice of notices) {
    const text = (await readFile(path.join(root, notice), "utf8")).replace(/\s+/g, " ");
    if (/permission is hereby granted|permission to use, copy|permission is granted to anyone|redistribution and use|terms and conditions for use, reproduction|anyone is free to copy|each contributor licenses you/i.test(text)) {
      return {notices, upstream: supplemental?.source ?? buffersUpstream};
    }
  }
  throw new Error("缺少可分发的许可正文：" + key + "@" + meta.version);
}
