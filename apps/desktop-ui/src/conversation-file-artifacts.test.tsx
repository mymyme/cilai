import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ConversationFileArtifacts } from "./conversation-file-artifacts";
import type { ConversationArtifact } from "./ai-artifacts";

afterEach(cleanup);

test.each([
  ["/项目/成果/页面.html", "/项目", "成果/页面.html"],
  ["C:\\项目\\成果\\页面.html", "c:\\项目", "成果/页面.html"],
  ["/Users/user/.cilai-builds/desktop/tmp/task/files/页面.html", "/项目", "…/files/页面.html"],
  ["资料/2026年/11月/成果/报告.docx", "/项目", "资料/…/成果/报告.docx"],
  ["/项目备份/成果/页面.html", "/项目", "…/成果/页面.html"],
  ["/private/tmp/task/files/页面.html", "", "…/files/页面.html"],
  ["/项目/成果/方案#一?.html", "/项目", "成果/方案#一?.html"],
  [".env", "/项目", ".env"],
])("路径显示简洁且文件操作仍使用完整产物：%s", (path, workspaceRoot, label) => {
  const artifact: ConversationArtifact = { artifactId: "document", artifactType: "document", label: path, path, version: { digest: "snapshot-digest", sizeBytes: 10, createdAt: 1 } };
  const onOpen = vi.fn(), onContext = vi.fn();
  render(<ConversationFileArtifacts artifacts={[artifact]} onContext={onContext} onOpen={onOpen} workspaceRoot={workspaceRoot}/>);
  const region = screen.getByRole("region", { name: "本次运行文件" });
  const file = within(region).getByRole("button");
  expect(file.textContent).toBe(label);
  expect(file.title).toBe(path);
  fireEvent.click(file);
  expect(onOpen).toHaveBeenCalledWith(artifact);
  fireEvent.contextMenu(file);
  expect(onContext.mock.calls[0][1]).toBe(artifact);
});

test("多文件列表可以独立收起与展开且保留原有文件入口", () => {
  const artifacts: ConversationArtifact[] = ["报告.pdf", "附表.xlsx"].map(path => ({ artifactId: path, artifactType: "document", label: path, path }));
  const onOpen = vi.fn();
  render(<><ConversationFileArtifacts artifacts={artifacts} onContext={vi.fn()} onOpen={onOpen}/><ConversationFileArtifacts artifacts={artifacts} onContext={vi.fn()} onOpen={onOpen}/></>);
  const [first, second] = screen.getAllByRole("region", { name: "本次运行文件" });
  const toggle = within(first).getByRole("button", { name: "收起文件列表" });
  const otherToggle = within(second).getByRole("button", { name: "收起文件列表" });
  expect(toggle.getAttribute("aria-controls")).not.toBe(otherToggle.getAttribute("aria-controls"));
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(first).queryByRole("button", { name: "打开文件 报告.pdf" })).toBeNull();
  expect(within(second).getByRole("button", { name: "打开文件 报告.pdf" })).toBeTruthy();
  fireEvent.click(within(first).getByRole("button", { name: "展开文件列表" }));
  fireEvent.click(within(first).getByRole("button", { name: "打开文件 附表.xlsx" }));
  expect(onOpen).toHaveBeenCalledWith(artifacts[1]);
});
