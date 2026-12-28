import { desktopAPI } from "./desktop";
import { randomUuid } from "./uuid";

const CLIENT_ID_KEY = "lite-ide-client-id";
let cachedClientId: string | null = null;

export function getClientId(): string {
	if (cachedClientId) return cachedClientId;
	let id: string | null = desktopAPI?.clientId ?? null;
	try {
		if (id) sessionStorage.setItem(CLIENT_ID_KEY, id);
		id = id ?? sessionStorage.getItem(CLIENT_ID_KEY);
		if (!id) {
			id = randomUuid();
			sessionStorage.setItem(CLIENT_ID_KEY, id);
		}
	} catch {
		id = id ?? randomUuid();
	}
	cachedClientId = id;
	return id;
}
