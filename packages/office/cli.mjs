import { readFileSync } from "node:fs";
import { withBundledEngine } from "./engine.mjs";
import { transformOffice } from "./transform.mjs";
const cancel = new AbortController();
const owner = process.ppid;
const watcher = process.env.CILAI_OFFICE_CONTROL
  ? setInterval(() => {
      try {
        if (
          process.ppid !== owner ||
          readFileSync(process.env.CILAI_OFFICE_CONTROL).length > 0
        )
          cancel.abort();
      } catch {
        cancel.abort();
      }
    }, 150)
  : null;
watcher?.unref();
try {
  const chunks = [];
  let received = 0;
  for await (const chunk of process.stdin) {
    received += chunk.length;
    if (received > 50 * 1024 * 1024) throw new Error("Office 请求超过容量限制");
    chunks.push(chunk);
  }
  const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const result =
    request.calculate || request.render
      ? await withBundledEngine((engines) =>
          transformOffice(request, { ...engines, signal: cancel.signal }),
        )
      : await transformOffice(request);
  cancel.signal.throwIfAborted();
  const { bytes, ...fields } = result;
  process.stdout.write(
    JSON.stringify(
      bytes
        ? { ...fields, contentBase64: Buffer.from(bytes).toString("base64") }
        : fields,
    ),
  );
} catch (error) {
  process.stderr.write(
    (error instanceof Error ? error.message : "文档处理失败").slice(0, 1000),
  );
  process.exitCode = 1;
} finally {
  if (watcher) clearInterval(watcher);
}
