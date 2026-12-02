use crate::application_tool_adapter::ScopeValidator;
use contexthub_platform_adapter::executable_search::{BundledExecutable, bundled_executable_path};
use serde_json::Value;
use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

fn read_output(stream: impl Read, limit: u64) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    stream
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.len() as u64 > limit {
        return Err("Office 输出超过容量限制".into());
    }
    Ok(buf)
}
struct WorkerControl(std::path::PathBuf);
impl Drop for WorkerControl {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
pub(super) fn run_worker(
    entry: &str,
    input: &Value,
    validate: &ScopeValidator,
) -> Result<Value, String> {
    validate()?;
    let node =
        bundled_executable_path(BundledExecutable::PersonalNode).map_err(|e| e.to_string())?;
    let sidecars = node.parent().ok_or("Office 运行目录不可用")?;
    let root = sidecars.join("office-runtime");
    let mut command = Command::new(&node);
    command
        .env_clear()
        .current_dir(&root)
        .args(["--max-old-space-size=256", entry])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in ["SystemRoot", "TMP", "TEMP", "TMPDIR", "LANG"] {
        if let Some(v) = std::env::var_os(key) {
            command.env(key, v);
        }
    }
    let bytes = serde_json::to_vec(input).map_err(|e| e.to_string())?;
    if bytes.len() > 50 * 1024 * 1024 {
        return Err("Office 请求超过容量限制".into());
    }
    let control = WorkerControl(
        std::env::temp_dir().join(format!("cilai-office-control-{}", uuid::Uuid::new_v4())),
    );
    let mut signal = contexthub_platform_adapter::security::create_new_restricted_file(&control.0)
        .map_err(|e| e.to_string())?;
    command.env("CILAI_OFFICE_CONTROL", &control.0);
    let mut cancelled = false;
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动 Office 组件：{e}"))?;
    let mut writer = child.stdin.take().ok_or("Office 输入不可用")?;
    let stdout = child.stdout.take().ok_or("Office 输出不可用")?;
    let stderr = child.stderr.take().ok_or("Office 错误流不可用")?;
    let write = thread::spawn(move || writer.write_all(&bytes));
    let read = thread::spawn(move || read_output(stdout, 50 * 1024 * 1024));
    let errors = thread::spawn(move || read_output(stderr, 65536));
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Ok(s),
            Ok(None) if start.elapsed() < Duration::from_secs(285) => {
                if !cancelled && (validate().is_err() || start.elapsed() > Duration::from_secs(245))
                {
                    cancelled = true;
                    let _ = signal.write_all(b"1").and_then(|()| signal.sync_all());
                }
                thread::sleep(Duration::from_millis(100))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break Err("Office 任务已取消或超时");
            }
        }
    };
    let written = write.join().map_err(|_| "Office 输入中断")?;
    let stdout = read.join().map_err(|_| "Office 输出中断")??;
    let stderr = errors.join().map_err(|_| "Office 错误流中断")??;
    if cancelled {
        return Err("Office 任务已取消或超时".into());
    }
    if !status?.success() {
        return Err(String::from_utf8_lossy(&stderr)
            .chars()
            .take(1000)
            .collect());
    }
    written.map_err(|e| e.to_string())?;
    serde_json::from_slice(&stdout).map_err(|_| "Office 回执无效".into())
}
