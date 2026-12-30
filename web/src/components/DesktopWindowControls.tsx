import { useEffect, useState } from "react";
import { desktopAPI } from "../desktop";
import { useT } from "../i18n";

function CloseGlyph({ compact }: { compact: boolean }) {
	return compact ? (
		<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true">
			<path d="M3.25 3.25 8.75 8.75M8.75 3.25 3.25 8.75" />
		</svg>
	) : (
		<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
			<path d="M2.5 2.5 9.5 9.5M9.5 2.5 2.5 9.5" />
		</svg>
	);
}

function MinimizeGlyph({ compact }: { compact: boolean }) {
	return compact ? (
		<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true">
			<path d="M2.75 6h6.5" />
		</svg>
	) : (
		<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
			<path d="M2.5 6h7" />
		</svg>
	);
}

function MaximizeGlyph({ compact, maximized }: { compact: boolean; maximized: boolean }) {
	if (compact) {
		return maximized ? (
			<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
				<path d="M3 5.5h2.5V3M9 6.5H6.5V9" />
			</svg>
		) : (
			<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
				<path d="M3.25 6V3.25H6M8.75 6v2.75H6" />
			</svg>
		);
	}
	return maximized ? (
		<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" aria-hidden="true">
			<path d="M4 3.5V2.25h5.75V8H8.5" />
			<rect x="2.25" y="4" width="6" height="5.75" />
		</svg>
	) : (
		<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" aria-hidden="true">
			<rect x="2.25" y="2.25" width="7.5" height="7.5" />
		</svg>
	);
}

export function DesktopWindowControls() {
	const t = useT();
	const [maximized, setMaximized] = useState(false);

	useEffect(() => {
		if (!desktopAPI || desktopAPI.platform === "darwin") return;
		return desktopAPI.onWindowState((state) => {
			setMaximized(state.maximized || state.fullscreen);
		});
	}, []);

	if (!desktopAPI || desktopAPI.platform === "darwin") return null;

	const api = desktopAPI;
	const isWin32 = api.platform === "win32";
	const zoomLabel = t(maximized ? "windowRestore" : "windowMaximize");
	const closeLabel = t("windowClose");
	const minimizeLabel = t("windowMinimize");

	const closeButton = (
		<button
			key="close"
			type="button"
			className="desktop-window-close"
			aria-label={closeLabel}
			title={closeLabel}
			onClick={() => api.windowAction("close")}
		>
			<CloseGlyph compact={isWin32} />
		</button>
	);
	const minimizeButton = (
		<button
			key="minimize"
			type="button"
			className="desktop-window-minimize"
			aria-label={minimizeLabel}
			title={minimizeLabel}
			onClick={() => api.windowAction("minimize")}
		>
			<MinimizeGlyph compact={isWin32} />
		</button>
	);
	const zoomButton = (
		<button
			key="zoom"
			type="button"
			className="desktop-window-zoom"
			aria-label={zoomLabel}
			title={zoomLabel}
			aria-pressed={maximized}
			onClick={() => api.windowAction("toggle-maximize")}
		>
			<MaximizeGlyph compact={isWin32} maximized={maximized} />
		</button>
	);

	return (
		<div className="desktop-window-controls" role="group" aria-label={t("windowControls")}>
			{isWin32 ? [closeButton, minimizeButton, zoomButton] : [minimizeButton, zoomButton, closeButton]}
		</div>
	);
}
