#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Cursor};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, State, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const RUNTIME_ZIP: &[u8] = include_bytes!("../resources/runtime-bundle.zip");
const RUNTIME_HASH: &str = include_str!("../resources/runtime-hash.txt");

#[derive(Clone, Serialize)]
struct BridgeInfo {
    port: u16,
    token: String,
}

#[derive(Clone, Serialize)]
struct BootStatus {
    stage: String,
    message: String,
    percent: u8,
    bridge: Option<BridgeInfo>,
    error: Option<String>,
}

struct AppState {
    boot: Arc<Mutex<BootStatus>>,
    child: Arc<Mutex<Option<Child>>>,
}

fn set_boot_progress(boot: &Arc<Mutex<BootStatus>>, stage: &str, message: impl Into<String>, percent: u8) {
    if let Ok(mut s) = boot.lock() {
        s.stage = stage.to_string();
        s.message = message.into();
        s.percent = percent;
    }
}

fn resolve_data_dir() -> PathBuf {
    if let Ok(v) = env::var("LOCALMCP_DATA_DIR") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    #[cfg(target_os = "windows")]
    if let Ok(la) = env::var("LOCALAPPDATA") {
        return PathBuf::from(la).join("LocalMCP");
    }
    #[cfg(target_os = "macos")]
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("LocalMCP");
    }
    #[cfg(target_os = "linux")]
    if let Ok(xdg) = env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("LocalMCP");
        }
    }
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home).join(".local").join("share").join("LocalMCP");
    }
    env::temp_dir().join("LocalMCP")
}

fn run_clean_uninstall(purge_all: bool) {
    let data_dir = resolve_data_dir();
    let runtime_dir = data_dir.join("runtime");
    let exe_path = env::current_exe().unwrap_or_default();

    #[cfg(target_os = "windows")]
    {
        let data_str = data_dir.to_string_lossy().replace('\'', "''");
        let rt_str = runtime_dir.to_string_lossy().replace('\'', "''");
        let exe_str = exe_path.to_string_lossy().replace('\'', "''");

        let mut lines = vec![
            "Start-Sleep -Milliseconds 700".to_string(),
            format!(
                "Get-Process -Name node,cloudflared,cua-driver,cua-driver-uia -ErrorAction SilentlyContinue | Where-Object {{ $_.Path -and $_.Path.StartsWith('{}', [StringComparison]::OrdinalIgnoreCase) }} | Stop-Process -Force -ErrorAction SilentlyContinue",
                rt_str
            ),
            "Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'LocalMCP' -ErrorAction SilentlyContinue".to_string(),
            "Remove-Item -Path 'HKCU:\\Software\\Classes\\localmcp' -Recurse -Force -ErrorAction SilentlyContinue".to_string(),
            format!("Remove-Item -LiteralPath '{}' -Recurse -Force -ErrorAction SilentlyContinue", rt_str),
        ];
        if purge_all {
            lines.push(format!(
                "Remove-Item -LiteralPath '{}' -Recurse -Force -ErrorAction SilentlyContinue",
                data_str
            ));
        }
        if !exe_str.is_empty() {
            lines.push(format!(
                "Remove-Item -LiteralPath '{}' -Force -ErrorAction SilentlyContinue",
                exe_str
            ));
        }

        let script = lines.join("\n");
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.spawn();
    }

    #[cfg(unix)]
    {
        let _ = fs::remove_dir_all(&runtime_dir);
        if purge_all {
            let _ = fs::remove_dir_all(&data_dir);
        }
        if !exe_path.as_os_str().is_empty() {
            let _ = fs::remove_file(&exe_path);
        }
    }
}

fn ensure_runtime_extracted(data_dir: &Path, boot: &Arc<Mutex<BootStatus>>) -> Result<PathBuf, String> {
    let hash = RUNTIME_HASH.trim();
    let runtime_root = data_dir.join("runtime");
    let target_dir = runtime_root.join(hash);
    let ready_marker = target_dir.join(".ready");

    if ready_marker.exists() {
        set_boot_progress(boot, "starting", "Runtime cached — starting local MCP bridge...", 75);
        return Ok(target_dir);
    }

    set_boot_progress(boot, "extracting", "First launch: preparing runtime directory...", 5);
    fs::create_dir_all(&target_dir).map_err(|e| format!("Failed creating runtime dir: {e}"))?;

    let reader = Cursor::new(RUNTIME_ZIP);
    let mut archive = zip::ZipArchive::new(reader).map_err(|e| format!("Invalid embedded runtime zip: {e}"))?;
    let total = archive.len().max(1);

    for i in 0..archive.len() {
        if i % 25 == 0 || i + 1 == total {
            let pct = 5 + ((i * 70) / total) as u8;
            set_boot_progress(
                boot,
                "extracting",
                format!("First launch: unpacking runtime ({} / {} files)...", i + 1, total),
                pct.min(75),
            );
        }
        let mut file = archive.by_index(i).map_err(|e| format!("Zip entry error: {e}"))?;
        let Some(rel_path) = file.enclosed_name() else {
            continue;
        };
        let out_path = target_dir.join(rel_path);
        if file.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| format!("Mkdir error: {e}"))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("Mkdir parent error: {e}"))?;
            }
            let mut out_file = fs::File::create(&out_path).map_err(|e| format!("Create file error: {e}"))?;
            std::io::copy(&mut file, &mut out_file).map_err(|e| format!("Extract error: {e}"))?;

            #[cfg(unix)]
            {
                let in_bin = rel_path.starts_with("bin/");
                if in_bin {
                    let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(0o755));
                } else if let Some(mode) = file.unix_mode() {
                    let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(mode));
                }
            }
        }
    }

    fs::write(&ready_marker, hash).map_err(|e| format!("Failed writing ready marker: {e}"))?;

    if let Ok(entries) = fs::read_dir(&runtime_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && p != target_dir {
                let _ = fs::remove_dir_all(p);
            }
        }
    }

    Ok(target_dir)
}

fn spawn_node_bridge(runtime_dir: &Path, data_dir: &Path) -> Result<(Child, BridgeInfo, BufReader<ChildStdout>), String> {
    #[cfg(target_os = "windows")]
    let bundled_node = runtime_dir.join("bin").join("node.exe");
    #[cfg(not(target_os = "windows"))]
    let bundled_node = runtime_dir.join("bin").join("node");

    let node_bin = if bundled_node.exists() {
        bundled_node
    } else {
        PathBuf::from("node")
    };
    let bridge_script = runtime_dir.join("desktop").join("tauri-bridge.cjs");
    let bin_dir = runtime_dir.join("bin");
    let exe_path = env::current_exe().unwrap_or_default();

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&bridge_script)
        .current_dir(runtime_dir)
        .env("LOCALMCP_DATA_DIR", data_dir)
        .env("LOCALMCP_BIN_DIR", &bin_dir)
        .env("LOCALMCP_EXE_PATH", &exe_path)
        .env("LOCALMCP_RUNTIME_MODE", "portable")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().map_err(|e| format!("Failed spawning node bridge: {e}"))?;
    let stdout = child.stdout.take().ok_or("Missing bridge stdout")?;
    let stderr = child.stderr.take();
    let stderr_buf: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    if let Some(se) = stderr {
        let buf_clone = Arc::clone(&stderr_buf);
        thread::spawn(move || {
            let mut r = BufReader::new(se);
            let mut l = String::new();
            while let Ok(n) = r.read_line(&mut l) {
                if n == 0 {
                    break;
                }
                if let Ok(mut b) = buf_clone.lock() {
                    if b.len() < 4096 {
                        b.push_str(&l);
                    }
                }
                l.clear();
            }
        });
    }

    let mut reader = BufReader::new(stdout);
    let mut line = String::new();

    for _ in 0..40 {
        line.clear();
        let n = reader.read_line(&mut line).map_err(|e| format!("Bridge read error: {e}"))?;
        if n == 0 {
            break;
        }
        if let Some(json_part) = line.trim().strip_prefix("LOCALMCP_BRIDGE_READY ") {
            let val: serde_json::Value =
                serde_json::from_str(json_part).map_err(|e| format!("Invalid bridge ready JSON: {e}"))?;
            let port = val["port"].as_u64().ok_or("Missing bridge port")? as u16;
            let token = val["token"].as_str().ok_or("Missing bridge token")?.to_string();
            return Ok((child, BridgeInfo { port, token }, reader));
        }
    }

    let _ = child.kill();
    let _ = child.wait();
    let err_tail = stderr_buf.lock().map(|b| b.trim().to_string()).unwrap_or_default();
    if !err_tail.is_empty() {
        Err(format!("Node bridge exited before reporting ready:\n{err_tail}"))
    } else {
        Err("Node bridge exited before reporting ready".to_string())
    }
}

#[derive(Serialize)]
struct MaximizeResult {
    ok: bool,
    maximized: bool,
}

#[tauri::command]
fn get_boot_status(state: State<'_, AppState>) -> BootStatus {
    state
        .boot
        .lock()
        .map(|s| s.clone())
        .unwrap_or(BootStatus {
            stage: "error".to_string(),
            message: "State lock error".to_string(),
            percent: 0,
            bridge: None,
            error: Some("State lock error".to_string()),
        })
}

#[tauri::command]
fn get_bridge_info(state: State<'_, AppState>) -> Option<BridgeInfo> {
    state.boot.lock().ok().and_then(|s| s.bridge.clone())
}

#[tauri::command]
fn win_minimize(window: tauri::Window) {
    let _ = window.minimize();
}

#[tauri::command]
fn win_toggle_maximize(window: tauri::Window) -> MaximizeResult {
    let maximized = if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
        false
    } else {
        let _ = window.maximize();
        true
    };
    MaximizeResult { ok: true, maximized }
}

#[tauri::command]
fn win_close(window: tauri::Window) {
    let _ = window.hide();
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.iter().any(|a| a == "--uninstall") {
        let purge = args.iter().any(|a| a == "--purge");
        run_clean_uninstall(purge);
        return;
    }
    let start_silent = args.iter().any(|a| a == "--silent");

    let data_dir = resolve_data_dir();
    let _ = fs::create_dir_all(&data_dir);

    let boot_state = Arc::new(Mutex::new(BootStatus {
        stage: "init".to_string(),
        message: "Starting LocalMCP...".to_string(),
        percent: 5,
        bridge: None,
        error: None,
    }));
    let child_state: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));

    let boot_bg = Arc::clone(&boot_state);
    let child_bg = Arc::clone(&child_state);
    let data_dir_bg = data_dir.clone();

    let app = tauri::Builder::default()
        .manage(AppState {
            boot: boot_state,
            child: child_state,
        })
        .invoke_handler(tauri::generate_handler![
            get_boot_status,
            get_bridge_info,
            win_minimize,
            win_toggle_maximize,
            win_close
        ])
        .setup(move |app| {
            if !start_silent {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                }
            }

            let app_handle_bg = app.handle().clone();
            // Boot runtime extraction + Node bridge in background so the window opens immediately with live progress
            thread::spawn(move || {
                match ensure_runtime_extracted(&data_dir_bg, &boot_bg) {
                    Ok(runtime_dir) => {
                        set_boot_progress(&boot_bg, "starting", "Starting local MCP bridge...", 82);
                        match spawn_node_bridge(&runtime_dir, &data_dir_bg) {
                            Ok((child, info, mut reader)) => {
                                if let Ok(mut guard) = child_bg.lock() {
                                    *guard = Some(child);
                                }
                                if let Ok(mut s) = boot_bg.lock() {
                                    s.stage = "ready".to_string();
                                    s.message = "Connected — loading interface...".to_string();
                                    s.percent = 100;
                                    s.bridge = Some(info);
                                    s.error = None;
                                }
                                // Drain stdout and exit Tauri cleanly if the Node bridge exits (e.g. quit / uninstall)
                                thread::spawn(move || {
                                    let mut sink = String::new();
                                    while let Ok(n) = reader.read_line(&mut sink) {
                                        if n == 0 {
                                            break;
                                        }
                                        sink.clear();
                                    }
                                    app_handle_bg.exit(0);
                                });
                            }
                            Err(e) => {
                                if let Ok(mut s) = boot_bg.lock() {
                                    s.stage = "error".to_string();
                                    s.message = "Failed to start local MCP bridge".to_string();
                                    s.error = Some(e);
                                }
                            }
                        }
                    }
                    Err(e) => {
                        if let Ok(mut s) = boot_bg.lock() {
                            s.stage = "error".to_string();
                            s.message = "Failed to unpack LocalMCP runtime".to_string();
                            s.error = Some(e);
                        }
                    }
                }
            });

            let show_i = MenuItem::with_id(app, "show", "Open LocalMCP", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit LocalMCP", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("LocalMCP")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Failed to build LocalMCP Tauri app");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<AppState>() {
                if let Ok(mut guard) = state.child.lock() {
                    if let Some(mut c) = guard.take() {
                        #[cfg(target_os = "windows")]
                        {
                            let mut tk = Command::new("taskkill.exe");
                            tk.args(["/PID", &c.id().to_string(), "/T", "/F"])
                                .stdin(Stdio::null())
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .creation_flags(CREATE_NO_WINDOW);
                            let _ = tk.status();
                        }
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                }
            }
        }
    });
}
