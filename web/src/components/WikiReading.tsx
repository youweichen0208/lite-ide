import { useDialogFocus } from "../use-dialog-focus";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { FiX } from "react-icons/fi";
import { useT } from "../i18n";

export function WikiReadingDialog({ title, onClose, children, hideClose }: { hideClose?: boolean; title: string; onClose: () => void; children: ReactNode }) {
	const t = useT(), dialog = useDialogFocus<HTMLElement>();
	return createPortal(<div className="wiki-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
		<section ref={dialog} className="wiki-reading-dialog" role="dialog" aria-modal="true" aria-label={title} onKeyDown={e => {
			if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
		}}>
			<header><h2>{title}</h2>{!hideClose && <button aria-label={t("close")} onClick={onClose}><FiX /></button>}</header>
			{children}
		</section>
	</div>, document.querySelector(".wiki-document-dialog") ?? document.body);
}
