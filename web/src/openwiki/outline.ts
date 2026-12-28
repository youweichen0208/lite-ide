import { ChevronsLeft, ChevronsRight } from "lucide";
import { action, el } from "./dom";

export function createOutline(hostEl: HTMLElement, scroller: HTMLElement) {
	const panel = el("aside", "outline");
	panel.setAttribute("aria-label", "文档大纲");
	const shade = el("button", "shade");
	shade.type = "button";
	shade.setAttribute("aria-label", "关闭大纲");
	const show = action(ChevronsRight, "展开大纲", () => toggle(true), "icon-button show-outline");
	const hide = action(ChevronsLeft, "收起大纲", () => toggle(false), "icon-button outline-close");
	const title = el("button", "document-name");
	title.type = "button";
	const titleRow = el("div", "outline-title-row");
	titleRow.append(title, hide);
	const nav = el("nav");
	nav.setAttribute("aria-label", "章节");
	panel.append(titleRow, nav);
	hostEl.prepend(shade, panel, show);

	const isNarrow = () => hostEl.clientWidth > 0 && hostEl.clientWidth < 620;
	let desktop = true;
	let open = false;
	let lastNarrow = isNarrow();

	function toggle(value: boolean) {
		open = value;
		if (!isNarrow()) desktop = value;
		hostEl.classList.toggle("has-outline", open);
		hostEl.classList.toggle("is-narrow", isNarrow());
		panel.inert = !open;
		show.setAttribute("aria-expanded", String(open));
	}
	function closeOverlay() {
		if (isNarrow()) toggle(false);
	}

	const ro = new ResizeObserver(() => {
		const narrowNow = isNarrow();
		hostEl.classList.toggle("is-narrow", narrowNow);
		if (narrowNow !== lastNarrow) {
			lastNarrow = narrowNow;
			toggle(!narrowNow && desktop);
		}
		schedule();
	});
	ro.observe(hostEl);

	shade.onclick = closeOverlay;
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.key === "Escape" && open && isNarrow()) closeOverlay();
	};
	document.addEventListener("keydown", onKeyDown);
	toggle(!lastNarrow);

	let headings: HTMLElement[] = [];
	let active = -1;
	let signature = "";
	let raf = 0;

	function track() {
		raf = 0;
		if (!headings.length) return;
		let next = 0;
		const scrollerTop = scroller.getBoundingClientRect().top;
		for (const [i, h] of headings.entries()) {
			if (h.getBoundingClientRect().top > scrollerTop + 54) break;
			next = i;
		}
		if (next === active) return;
		nav.children[active]?.removeAttribute("aria-current");
		active = next;
		const item = nav.children[next] as HTMLElement | undefined;
		if (!item) return;
		item.setAttribute("aria-current", "location");
		if (
			item.offsetTop < nav.scrollTop ||
			item.offsetTop + item.offsetHeight > nav.clientHeight + nav.scrollTop
		) {
			nav.scrollTop = item.offsetTop - nav.clientHeight / 3;
		}
	}
	function schedule() {
		if (!raf) raf = requestAnimationFrame(track);
	}
	scroller.addEventListener("scroll", schedule, { passive: true });
	title.onclick = () => {
		scroller.scrollTop = 0;
		closeOverlay();
	};

	function refresh() {
		headings = Array.from(scroller.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
		const entries = headings.map((h) => [Number(h.tagName[1]), h.textContent?.trim() || "无标题"] as const);
		const key = JSON.stringify(entries);
		if (signature !== key) {
			signature = key;
			active = -1;
			const min = entries.reduce((n, [level]) => Math.min(level, n), 6);
			nav.replaceChildren(
				...entries.map(([level, text], i) => {
					const item = el("button", "outline-row", text);
					item.type = "button";
					item.style.paddingLeft = (level - min) * 15 + 8 + "px";
					item.title = text;
					item.onclick = () => {
						const h = headings[i];
						scroller.scrollTop += h.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 23;
						closeOverlay();
						track();
					};
					return item;
				}),
			);
			if (!entries.length) nav.append(el("div", "outline-empty", "添加标题后，这里会显示目录"));
		}
		schedule();
	}

	return {
		refresh,
		setVisible(visible: boolean) {
			desktop = visible;
			if (!isNarrow()) toggle(visible);
		},
		setName(name: string) {
			title.textContent = name.replace(/\.(md|markdown)$/i, "") || "未命名";
			title.title = name;
		},
		destroy() {
			if (raf) cancelAnimationFrame(raf);
			ro.disconnect();
			scroller.removeEventListener("scroll", schedule);
			document.removeEventListener("keydown", onKeyDown);
			shade.remove();
			panel.remove();
			show.remove();
		},
	};
}
