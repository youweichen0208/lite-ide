mod server;

use serde::Serialize;
use server::ServerHandle;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
	AppHandle, DragDropEvent, Manager, RunEvent, State, WebviewUrl, WebviewWindow,
	WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

#[cfg(target_os = "macos")]
use tauri::TitleBarStyle;

#[derive(Default)]
struct CloseGuardState {
	ready: AtomicBool,
	approved: AtomicBool,
	pending_id: Mutex<Option<String>>,
}

struct AppState {
	_server: Arc<ServerHandle>,
	close_guard: Arc<CloseGuardState>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowStatePayload {
	maximized: bool,
	fullscreen: bool,
	visible: bool,
	fullscreen_settling: bool,
}

fn current_window_state(window: &WebviewWindow) -> WindowStatePayload {
	WindowStatePayload {
		maximized: window.is_maximized().unwrap_or(false),
		fullscreen: window.is_fullscreen().unwrap_or(false),
		visible: window.is_visible().unwrap_or(true),
		fullscreen_settling: false,
	}
}

fn emit_window_state(window: &WebviewWindow) {
	let payload = current_window_state(window);
	if let Ok(json) = serde_json::to_string(&payload) {
		let _ = window.eval(format!(
			"window.dispatchEvent(new CustomEvent('lite-tauri-window-state', {{ detail: {json} }}));"
		));
	}
}

fn platform_name() -> &'static str {
	#[cfg(target_os = "macos")]
	{
		"darwin"
	}
	#[cfg(target_os = "windows")]
	{
		"win32"
	}
	#[cfg(not(any(target_os = "macos", target_os = "windows")))]
	{
		"linux"
	}
}

fn build_bridge_script(client_id: &str) -> String {
	let platform_json = serde_json::to_string(platform_name()).unwrap_or_else(|_| "\"darwin\"".into());
	let client_id_json = serde_json::to_string(client_id).unwrap_or_else(|_| "\"\"".into());
	format!(
		r#"(function() {{
	if (window.liteTauriAPI) return;
	const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args || {{}});
	window.liteTauriAPI = {{
		platform: {platform_json},
		clientId: {client_id_json},
		windowAction: (action) => {{
			if (action === "minimize" || action === "toggle-maximize" || action === "close") {{
				return invoke("lite_window_action", {{ action }});
			}}
		}},
		pickDirectory: (defaultPath) => invoke("lite_pick_directory", {{
			defaultPath: typeof defaultPath === "string" ? defaultPath : null
		}}),
		onWindowState: (callback) => {{
			let active = true;
			const normalize = (s) => ({{
				maximized: !!s.maximized,
				fullscreen: !!s.fullscreen,
				visible: s.visible !== false,
				fullscreenSettling: !!s.fullscreenSettling,
			}});
			const onEvent = (ev) => {{ if (active && ev.detail) callback(normalize(ev.detail)); }};
			window.addEventListener("lite-tauri-window-state", onEvent);
			invoke("lite_window_state_read").then((s) => {{ if (active && s) callback(normalize(s)); }}).catch(() => {{}});
			return () => {{
				active = false;
				window.removeEventListener("lite-tauri-window-state", onEvent);
			}};
		}},
		onBeforeClose: (callback) => {{
			const onEvent = async (ev) => {{
				const id = ev.detail && ev.detail.id;
				if (!id) return;
				let allow = false;
				try {{ allow = (await callback()) === true; }} catch {{}}
				invoke("lite_close_result", {{ id, allow }}).catch(() => {{}});
			}};
			window.addEventListener("lite-tauri-before-close", onEvent);
			invoke("lite_close_ready", {{ ready: true }}).catch(() => {{}});
			return () => {{
				window.removeEventListener("lite-tauri-before-close", onEvent);
				invoke("lite_close_ready", {{ ready: false }}).catch(() => {{}});
			}};
		}},
		onFileDrop: (callback) => {{
			const onEvent = (ev) => {{ if (ev.detail) callback(ev.detail); }};
			window.addEventListener("lite-tauri-file-drop", onEvent);
			return () => window.removeEventListener("lite-tauri-file-drop", onEvent);
		}},
	}};
}})();"#
	)
}

#[tauri::command]
fn lite_window_action(window: WebviewWindow, action: String) -> Result<(), String> {
	match action.as_str() {
		"minimize" => window.minimize().map_err(|e| e.to_string()),
		"toggle-maximize" => {
			if window.is_maximized().unwrap_or(false) {
				window.unmaximize().map_err(|e| e.to_string())
			} else {
				window.maximize().map_err(|e| e.to_string())
			}
		}
		"close" => window.close().map_err(|e| e.to_string()),
		_ => Ok(()),
	}
}

#[tauri::command]
fn lite_window_state_read(window: WebviewWindow) -> WindowStatePayload {
	current_window_state(&window)
}

#[tauri::command]
async fn lite_pick_directory(
	app: AppHandle,
	default_path: Option<String>,
) -> Result<Option<String>, String> {
	let result = tauri::async_runtime::spawn_blocking(move || {
		let mut builder = app.dialog().file();
		if let Some(dir) = default_path {
			let p = PathBuf::from(dir);
			if p.is_dir() {
				builder = builder.set_directory(p);
			}
		}
		builder
			.blocking_pick_folder()
			.and_then(|fp| fp.into_path().ok())
			.map(|p| p.to_string_lossy().to_string())
	})
	.await
	.map_err(|e| e.to_string())?;
	Ok(result)
}

#[tauri::command]
fn lite_close_ready(state: State<'_, AppState>, ready: bool) {
	state.close_guard.ready.store(ready, Ordering::SeqCst);
}

#[tauri::command]
fn lite_close_result(window: WebviewWindow, state: State<'_, AppState>, id: String, allow: bool) {
	let mut pending = state.close_guard.pending_id.lock().unwrap();
	if pending.as_deref() != Some(id.as_str()) {
		return;
	}
	*pending = None;
	drop(pending);
	if allow {
		state.close_guard.approved.store(true, Ordering::SeqCst);
		let _ = window.close();
	}
}

#[tauri::command]
fn lite_open_external(app: AppHandle, url: String) -> Result<(), String> {
	if !url.starts_with("http://") && !url.starts_with("https://") {
		return Err("Unsupported URL scheme".to_string());
	}
	app.opener()
		.open_url(url, None::<&str>)
		.map_err(|e| e.to_string())
}

pub fn run() {
	let server_holder: Arc<Mutex<Option<Arc<ServerHandle>>>> = Arc::new(Mutex::new(None));
	let server_holder_exit = Arc::clone(&server_holder);

	let app = tauri::Builder::default()
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_opener::init())
		.invoke_handler(tauri::generate_handler![
			lite_window_action,
			lite_window_state_read,
			lite_pick_directory,
			lite_close_ready,
			lite_close_result,
			lite_open_external,
		])
		.setup(move |app| {
			let resource_dir = app.path().resource_dir().ok();
			let server = Arc::new(
				ServerHandle::start(resource_dir)
					.map_err(|msg| std::io::Error::new(std::io::ErrorKind::Other, msg))?,
			);
			*server_holder.lock().unwrap() = Some(Arc::clone(&server));

			let close_guard = Arc::new(CloseGuardState::default());
			app.manage(AppState {
				_server: Arc::clone(&server),
				close_guard: Arc::clone(&close_guard),
			});

			let url: tauri::Url = server.url().parse()?;
			let bridge_js = build_bridge_script(&server.client_id);

			let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
				.title("Lite IDE")
				.inner_size(1280.0, 820.0)
				.min_inner_size(800.0, 600.0)
				.initialization_script(&bridge_js);

			#[cfg(target_os = "macos")]
			{
				builder = builder
					.title_bar_style(TitleBarStyle::Overlay)
					.hidden_title(true);
			}

			#[cfg(not(target_os = "macos"))]
			{
				builder = builder.decorations(false);
			}

			let window = builder.build()?;
			let win_for_events = window.clone();
			let guard_for_events = Arc::clone(&close_guard);

			window.on_window_event(move |event| match event {
				WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
					emit_window_state(&win_for_events);
				}
				WindowEvent::DragDrop(DragDropEvent::Drop { paths, position }) => {
					let scale = win_for_events.scale_factor().unwrap_or(1.0);
					let x = position.x / scale;
					let y = position.y / scale;
					let path_strings: Vec<String> = paths
						.iter()
						.map(|p| p.to_string_lossy().to_string())
						.collect();
					let payload = serde_json::json!({
						"paths": path_strings,
						"x": x,
						"y": y,
					});
					let _ = win_for_events.eval(format!(
						"window.dispatchEvent(new CustomEvent('lite-tauri-file-drop', {{ detail: {payload} }}));"
					));
				}
				WindowEvent::CloseRequested { api, .. } => {
					if guard_for_events.approved.load(Ordering::SeqCst)
						|| !guard_for_events.ready.load(Ordering::SeqCst)
					{
						return;
					}
					api.prevent_close();
					let id = Uuid::new_v4().to_string();
					*guard_for_events.pending_id.lock().unwrap() = Some(id.clone());
					let payload = serde_json::json!({ "id": id });
					let _ = win_for_events.eval(format!(
						"window.dispatchEvent(new CustomEvent('lite-tauri-before-close', {{ detail: {payload} }}));"
					));
				}
				_ => {}
			});

			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("error while building Lite IDE Tauri application");

	app.run(move |_app_handle, event| {
		if matches!(event, RunEvent::Exit) {
			if let Some(server) = server_holder_exit.lock().unwrap().take() {
				server.stop();
			}
		}
	});
}
