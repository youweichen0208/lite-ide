import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useT } from "../i18n";
import { randomUuid } from "../uuid";
import type { ClientMessage, ServerMessage } from "../types";

/** Create a new file or folder inside the active workspace via WebSocket. */
export function CreateFileForm({
	cwd,
	kind = "file",
	disabled,
	send,
	fileResult,
	onCreated,
	onCancel,
}: {
	cwd: string;
	kind?: "file" | "directory";
	disabled?: boolean;
	send: (msg: ClientMessage) => boolean;
	fileResult: Extract<ServerMessage, { type: "file_result" }> | null;
	onCreated: (path: string) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const [path, setPath] = useState("");
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const pendingId = useRef<string | null>(null);
	const errorId = useId();
	const canCreate = !!path.split("/").at(-1)?.trim();

	useEffect(() => {
		if (!pendingId.current || !fileResult || fileResult.operation !== "create" || fileResult.requestId !== pendingId.current) return;
		pendingId.current = null;
		setBusy(false);
		if (fileResult.ok) onCreated(fileResult.path);
		else setError(fileResult.error || t("fileSaveFailed"));
	}, [fileResult, onCreated, t]);

	const label = t(kind === "directory" ? "newWorkspaceFolder" : "newWorkspaceFile");
	const fieldLabel = t(kind === "directory" ? "workspaceFolderPath" : "workspaceFilePath");
	const placeholder = t(kind === "directory" ? "workspaceFolderPlaceholder" : "workspaceFilePlaceholder");

	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (busy || disabled || !canCreate) return;
		const requestId = randomUuid();
		pendingId.current = requestId;
		setBusy(true);
		setError("");
		if (!send({ type: "create_file", path: path.trim(), kind, requestId, cwd })) {
			pendingId.current = null;
			setBusy(false);
			setError(t("connecting"));
		}
	};

	return (
		<form className="create-file-form" aria-label={label} onSubmit={submit}>
			<label>
				{fieldLabel}
				<input
					autoFocus
					value={path}
					aria-label={fieldLabel}
					aria-invalid={!!error}
					aria-describedby={error ? errorId : undefined}
					placeholder={placeholder}
					disabled={busy}
					onChange={(event) => { setPath(event.target.value); setError(""); }}
					onKeyDown={(event) => {
						if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
						if (event.key === "Escape") { event.stopPropagation(); if (!busy) onCancel(); }
					}}
				/>
			</label>
			{error && <p id={errorId} role="alert">{error}</p>}
			<div>
				<button type="button" disabled={busy} onClick={onCancel}>{t("cancel")}</button>
				<button type="submit" disabled={busy || disabled || !canCreate}>
					{t(busy ? "saving" : kind === "directory" ? "createWorkspaceFolder" : "createWorkspaceFile")}
				</button>
			</div>
		</form>
	);
}
