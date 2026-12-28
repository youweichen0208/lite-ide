import { useEffect } from "react";
import { FiX } from "react-icons/fi";
import { useI18n } from "../i18n";
import { isTopDialog, useDialogFocus } from "../use-dialog-focus";
import { AppearancePanel } from "./AppearancePanel";

export function SettingsModal({ onClose }: { onClose(): void }) {
	const { t, locale, setLocale } = useI18n();
	const ref = useDialogFocus();
	useEffect(() => {
		const key = (e: KeyboardEvent) => {
			if (e.key === "Escape" && isTopDialog(ref.current)) onClose();
		};
		document.addEventListener("keydown", key);
		return () => document.removeEventListener("keydown", key);
	}, [ref, onClose]);

	return (
		<div className="modal-backdrop" onClick={onClose}>
			<div
				ref={ref}
				role="dialog"
				aria-modal="true"
				aria-label={t("settingsTitle")}
				tabIndex={-1}
				className="modal settings-modal ide-settings-modal"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="modal-head">
					<h2>{t("settingsTitle")}</h2>
					<button type="button" className="icon-btn" aria-label={t("close")} onClick={onClose}>
						<FiX />
					</button>
				</div>
				<div className="modal-body">
					<div className="set-section">
						<div className="appearance-follow">
							<div>
								<span>{t("languageLabel")}</span>
							</div>
							<div role="group" className="scene-options" aria-label={t("languageLabel")}>
								<button type="button" aria-pressed={locale === "zh"} onClick={() => setLocale("zh")}>中文</button>
								<button type="button" aria-pressed={locale === "en"} onClick={() => setLocale("en")}>English</button>
							</div>
						</div>
						<AppearancePanel />
					</div>
				</div>
			</div>
		</div>
	);
}
