import { mist, randomSequence } from "./season-art";

type Pen = CanvasRenderingContext2D;
export type SnowPalette = {
	ink: string;
	glow: string;
	twig: string;
	powder: string;
	drift: string;
	frost: string;
};

/** Compact vertical strip above the terminal frame for the organic snow cap and drifting dots. */
export const SNOW_CAP_SKY = 8;

function smoothstep(edge0: number, edge1: number, x: number): number {
	const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
	return t * t * (3 - 2 * t);
}

/** Smooth undulating snowdrift pillow resting along the top edge of the rounded bezel. */
function drawSnowCap(ctx: Pen, width: number, color: SnowPalette) {
	const inset = Math.min(18, Math.max(10, width * 0.03));
	const left = inset;
	const right = width - inset;
	if (right - left < 24) return;

	const baseY = SNOW_CAP_SKY + 1;
	const points: Array<[number, number]> = [];
	const step = 3;
	for (let x = left; x <= right; x += step) {
		const clampedX = Math.min(x, right);
		const edgeDist = Math.min(clampedX - left, right - clampedX);
		const taper = smoothstep(0, 22, edgeDist);
		const wave =
			1.15 * Math.sin(clampedX / 27 + 0.4) +
			0.7 * Math.cos(clampedX / 13 + 1.1) +
			0.45 * Math.sin(clampedX / 53);
		const depth = (4.6 + wave * 0.65) * taper;
		points.push([clampedX, baseY - depth]);
	}
	if (points.at(-1)?.[0] !== right) {
		points.push([right, baseY]);
	}

	ctx.save();
	ctx.beginPath();
	ctx.moveTo(left, baseY);
	for (let i = 0; i < points.length; i++) {
		const [px, py] = points[i];
		if (i === 0) {
			ctx.lineTo(px, py);
		} else {
			const [prevX, prevY] = points[i - 1];
			const midX = (prevX + px) / 2;
			const midY = (prevY + py) / 2;
			ctx.quadraticCurveTo(prevX, prevY, midX, midY);
		}
	}
	ctx.lineTo(right, baseY);
	ctx.closePath();

	// Soft icy-blue snow pillow gradient
	const fill = ctx.createLinearGradient(0, baseY - 10, 0, baseY);
	fill.addColorStop(0, color.drift);
	fill.addColorStop(0.42, color.powder);
	fill.addColorStop(1, color.glow);
	ctx.globalAlpha = 0.92;
	ctx.fillStyle = fill;
	ctx.fill();

	// Crisp pale-blue top ridge stroke
	ctx.beginPath();
	ctx.moveTo(left + 1, baseY - 0.5);
	for (let i = 1; i < points.length - 1; i++) {
		const [prevX, prevY] = points[i - 1];
		const [px, py] = points[i];
		ctx.quadraticCurveTo(prevX, prevY, (prevX + px) / 2, (prevY + py) / 2);
	}
	ctx.lineTo(right - 1, baseY - 0.5);
	ctx.strokeStyle = color.ink;
	ctx.globalAlpha = 0.52;
	ctx.lineWidth = 1.15;
	ctx.lineCap = "round";
	ctx.stroke();

	// Soft inner specular highlight just below the crest
	ctx.beginPath();
	ctx.moveTo(left + 8, baseY - 1.5);
	for (let i = 2; i < points.length - 2; i++) {
		const [prevX, prevY] = points[i - 1];
		const [px, py] = points[i];
		ctx.quadraticCurveTo(prevX, prevY + 1.6, (prevX + px) / 2, (prevY + py) / 2 + 1.6);
	}
	ctx.strokeStyle = color.glow;
	ctx.globalAlpha = 0.65;
	ctx.lineWidth = 1;
	ctx.stroke();
	ctx.restore();
}

/** Delicate feathery dendritic frost fern branch radiating from a corner edge. */
function drawFrostFern(
	ctx: Pen,
	x: number,
	y: number,
	angle: number,
	length: number,
	color: string,
	alpha: number,
) {
	const ex = x + Math.cos(angle) * length;
	const ey = y + Math.sin(angle) * length;
	ctx.save();
	ctx.strokeStyle = color;
	ctx.lineCap = "round";
	ctx.globalAlpha = alpha;
	ctx.lineWidth = 0.95;
	ctx.beginPath();
	ctx.moveTo(x, y);
	ctx.lineTo(ex, ey);
	ctx.stroke();

	// Secondary crystalline barbs along the stem
	const steps = Math.max(3, Math.floor(length / 7));
	ctx.lineWidth = 0.72;
	for (let i = 1; i <= steps; i++) {
		const frac = i / (steps + 0.6);
		const bx = x + (ex - x) * frac;
		const by = y + (ey - y) * frac;
		const barbLen = length * (1 - frac * 0.68) * 0.28;
		ctx.globalAlpha = alpha * (1 - frac * 0.45);
		for (const side of [-1, 1]) {
			const barbAngle = angle + side * 0.78;
			ctx.beginPath();
			ctx.moveTo(bx, by);
			ctx.lineTo(bx + Math.cos(barbAngle) * barbLen, by + Math.sin(barbAngle) * barbLen);
			ctx.stroke();
		}
	}
	ctx.restore();
}

/** Corner frost cluster (delicate perimeter rime kept close to the corner so terminal text stays crisp).
 *  Coordinates assume the corner sits at (0, 0) extending into +x, +y. */
function drawFrostCorner(ctx: Pen, color: SnowPalette, primary: boolean) {
	const random = randomSequence(primary ? 1221 : 491);
	const spreadX = primary ? 64 : 44;
	const spreadY = primary ? 46 : 32;

	// Whisper-soft radial icy mist confined strictly to the corner margin
	mist(ctx, 6, 5, primary ? 44 : 28, color.frost, primary ? 0.075 : 0.05);

	// Fine crystalline stipple dust fading smoothly into the center
	const dots = primary ? 96 : 48;
	ctx.save();
	for (let i = 0; i < dots; i++) {
		const u = random() ** 2.2;
		const v = random() ** 2.2;
		const x = u * spreadX;
		const y = v * spreadY;
		const fade = Math.max(0, 1 - x / spreadX - y / spreadY);
		if (fade <= 0.06) continue;
		const r = 0.5 + random() * (primary ? 0.85 : 0.7);
		ctx.fillStyle = random() < 0.38 ? color.ink : color.frost;
		ctx.globalAlpha = fade * (0.07 + random() * (primary ? 0.22 : 0.16));
		ctx.beginPath();
		ctx.arc(x, y, r, 0, Math.PI * 2);
		ctx.fill();
	}
	ctx.restore();

	// Feathery dendritic ice-fern needles radiating delicately from the corner rim
	if (primary) {
		drawFrostFern(ctx, 2, 2, 0.78, 22, color.ink, 0.24);
		drawFrostFern(ctx, 11, 1, 1.12, 16, color.ink, 0.18);
		drawFrostFern(ctx, 1, 12, 0.42, 15, color.ink, 0.18);
		drawFrostFern(ctx, 24, 1, 1.38, 12, color.frost, 0.16);
		drawFrostFern(ctx, 1, 26, 0.22, 11, color.frost, 0.15);
		drawSnowflakeCrystal(ctx, 20, 14, 4.6, 0.28, color.ink, 0.42);
		drawSnowflakeCrystal(ctx, 36, 9, 3.1, 0.82, color.frost, 0.34);
	} else {
		drawFrostFern(ctx, 2, 2, 0.76, 15, color.ink, 0.18);
		drawFrostFern(ctx, 10, 1, 1.16, 10, color.frost, 0.14);
		drawFrostFern(ctx, 1, 10, 0.36, 10, color.frost, 0.14);
		drawSnowflakeCrystal(ctx, 14, 11, 3.4, 0.5, color.ink, 0.32);
	}
}

/** Delicate 6-point dendritic crystalline snowflake with miniature side barbs. */
export function drawSnowflakeCrystal(
	ctx: Pen,
	x: number,
	y: number,
	radius: number,
	rotation: number,
	color: string,
	alpha: number,
) {
	if (alpha <= 0.01 || radius < 1.5) return;
	ctx.save();
	ctx.translate(x, y);
	ctx.rotate(rotation);
	ctx.strokeStyle = color;
	ctx.fillStyle = color;
	ctx.globalAlpha = alpha;
	ctx.lineCap = "round";
	ctx.lineWidth = Math.max(0.75, radius * 0.17);

	const branchAt = radius * 0.58;
	const branchLen = radius * 0.34;
	const branchAngle = Math.PI / 5;

	for (let i = 0; i < 6; i++) {
		const a = (i * Math.PI) / 3;
		const cos = Math.cos(a);
		const sin = Math.sin(a);
		ctx.beginPath();
		ctx.moveTo(0, 0);
		ctx.lineTo(cos * radius, sin * radius);
		ctx.stroke();

		if (radius >= 3.2) {
			const bx = cos * branchAt;
			const by = sin * branchAt;
			ctx.beginPath();
			ctx.moveTo(bx, by);
			ctx.lineTo(bx + Math.cos(a + branchAngle) * branchLen, by + Math.sin(a + branchAngle) * branchLen);
			ctx.moveTo(bx, by);
			ctx.lineTo(bx + Math.cos(a - branchAngle) * branchLen, by + Math.sin(a - branchAngle) * branchLen);
			ctx.stroke();
		}
	}

	ctx.beginPath();
	ctx.arc(0, 0, Math.max(0.7, radius * 0.16), 0, Math.PI * 2);
	ctx.fill();
	ctx.restore();
}

function roundedRectPath(ctx: Pen, x: number, y: number, w: number, h: number, r: number) {
	const radius = Math.min(r, w / 2, h / 2);
	ctx.beginPath();
	ctx.moveTo(x + radius, y);
	ctx.arcTo(x + w, y, x + w, y + h, radius);
	ctx.arcTo(x + w, y + h, x, y + h, radius);
	ctx.arcTo(x, y + h, x, y, radius);
	ctx.arcTo(x, y, x + w, y, radius);
	ctx.closePath();
}

export function makeWinterScene(ground: Pen, ctx: Pen, width: number, height: number, color: SnowPalette) {
	// 1. Slim organic wavy snowdrift cap resting directly atop the outer bezel
	drawSnowCap(ground, width, color);

	// 2. Delicate inner corner frost clipped cleanly inside the single 12px card border
	const bezel = 1;
	const innerW = Math.max(0, width - bezel * 2);
	const innerH = Math.max(0, height - bezel * 2);
	if (innerW > 40 && innerH > 40) {
		ground.save();
		roundedRectPath(ground, bezel, SNOW_CAP_SKY + bezel, innerW, innerH, 11);
		ground.clip();

		// Top-right primary crystalline frost
		ground.save();
		ground.translate(width - bezel, SNOW_CAP_SKY + bezel);
		ground.scale(-1, 1);
		drawFrostCorner(ground, color, true);
		ground.restore();

		// Bottom-left subtle crystalline frost
		ground.save();
		ground.translate(bezel, SNOW_CAP_SKY + height - bezel);
		ground.scale(1, -1);
		drawFrostCorner(ground, color, false);
		ground.restore();

		ground.restore();
	}

	// 3. Minimal micro-snowdots drifting gently above the snow cap
	const random = randomSequence(1807);
	const count = Math.max(4, Math.round(width / 72));
	const flakes = Array.from({ length: count }, (_, i) => ({
		x: 16 + ((i + 0.25 + random() * 0.5) * Math.max(40, width - 32)) / count,
		phase: random(),
		speed: 0.09 + 0.08 * random(),
		sway: Math.PI * 2 * random(),
		radius: i % 3 === 0 ? 1.35 : 0.95,
	}));

	return (seconds: number) => {
		ctx.clearRect(0, 0, width, SNOW_CAP_SKY);
		for (const flake of flakes) {
			const t = (seconds * flake.speed + flake.phase) % 1;
			const wave = t * Math.PI * 2 + flake.sway;
			const x = flake.x + Math.sin(wave) * 5;
			const y = 2 + t * (SNOW_CAP_SKY - 9);
			const opacity = Math.min(1, t * 4, (1 - t) * 5) * 0.62;
			ctx.save();
			ctx.fillStyle = flake.phase > 0.35 ? color.ink : color.frost;
			ctx.globalAlpha = opacity;
			ctx.beginPath();
			ctx.arc(x, y, flake.radius, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}
	};
}

/** Gentle drifting glacier-blue snowdots and a slim wavy snowdrift horizon
 *  for the empty editor canvas (low-contrast, calm ambient backdrop). */
export function makeEmptyCanvasSnow(ctx: Pen, width: number, height: number, color: SnowPalette) {
	const random = randomSequence(3141);
	const count = Math.min(36, Math.max(14, Math.round(width / 26)));
	const flakes = Array.from({ length: count }, (_, i) => ({
		x: ((i + 0.15 + random() * 0.7) * width) / count,
		phase: random(),
		speed: 0.018 + 0.026 * random(),
		sway: Math.PI * 2 * random(),
		swayAmp: 6 + random() * 10,
		radius: 1.0 + random() * 2.1,
		alpha: 0.2 + random() * 0.36,
		tint: random() < 0.55 ? color.ink : color.frost,
	}));

	const drawHorizon = () => {
		if (width < 40 || height < 80) return;
		const baseY = height;
		const step = 6;
		const points: Array<[number, number]> = [];
		for (let x = 0; x <= width + step; x += step) {
			const cx = Math.min(x, width);
			const wave =
				2.4 * Math.sin(cx / 42 + 0.3) +
				1.3 * Math.cos(cx / 19 + 1.2) +
				0.9 * Math.sin(cx / 85);
			const depth = 9.5 + wave;
			points.push([cx, baseY - depth]);
		}

		ctx.save();
		ctx.beginPath();
		ctx.moveTo(0, baseY);
		for (let i = 0; i < points.length; i++) {
			const [px, py] = points[i];
			if (i === 0) ctx.lineTo(px, py);
			else {
				const [prevX, prevY] = points[i - 1];
				ctx.quadraticCurveTo(prevX, prevY, (prevX + px) / 2, (prevY + py) / 2);
			}
		}
		ctx.lineTo(width, baseY);
		ctx.closePath();

		const grad = ctx.createLinearGradient(0, baseY - 14, 0, baseY);
		grad.addColorStop(0, color.drift);
		grad.addColorStop(0.55, color.powder);
		grad.addColorStop(1, color.glow);
		ctx.globalAlpha = 0.58;
		ctx.fillStyle = grad;
		ctx.fill();

		// Delicate wavy crest line
		ctx.beginPath();
		for (let i = 0; i < points.length; i++) {
			const [px, py] = points[i];
			if (i === 0) ctx.moveTo(px, py);
			else {
				const [prevX, prevY] = points[i - 1];
				ctx.quadraticCurveTo(prevX, prevY, (prevX + px) / 2, (prevY + py) / 2);
			}
		}
		ctx.strokeStyle = color.ink;
		ctx.globalAlpha = 0.38;
		ctx.lineWidth = 1.1;
		ctx.stroke();
		ctx.restore();
	};

	return (seconds: number) => {
		ctx.clearRect(0, 0, width, height);
		drawHorizon();
		for (const flake of flakes) {
			const t = (seconds * flake.speed + flake.phase) % 1;
			const wave = t * Math.PI * 2 + flake.sway;
			const x = flake.x + Math.sin(wave) * flake.swayAmp;
			const y = t * Math.max(24, height - 16);
			const edgeFade = Math.min(1, t * 7, (1 - t) * 5);
			ctx.save();
			ctx.fillStyle = flake.tint;
			ctx.globalAlpha = flake.alpha * edgeFade;
			ctx.beginPath();
			ctx.arc(x, y, flake.radius, 0, Math.PI * 2);
			ctx.fill();
			ctx.restore();
		}
	};
}

export interface IslandSnowRect {
	x: number;
	y: number;
	width: number;
	height: number;
	kind: "sidebar" | "editor" | "console";
}

export interface WorkbenchSnowLayout {
	islands: IslandSnowRect[];
	editorRect: { x: number; y: number; width: number; height: number } | null;
}

/** Draw a slim, organic undulating ice-blue snow pillow resting atop a floating island roof. */
function drawIslandRoofSnow(ctx: Pen, rect: IslandSnowRect, color: SnowPalette, dark: boolean) {
	const inset = Math.min(20, Math.max(12, rect.width * 0.035));
	const left = rect.x + inset;
	const right = rect.x + rect.width - inset;
	if (right - left < 36) return;

	const baseY = rect.y + 1;
	const seedOffset = rect.kind === "sidebar" ? 0.35 : rect.kind === "editor" ? 1.7 : 3.1;
	const maxDepth = rect.kind === "console" ? 3.4 : 4.4;
	const points: Array<[number, number]> = [];
	const step = 4;

	for (let x = left; x <= right; x += step) {
		const cx = Math.min(x, right);
		const edgeDist = Math.min(cx - left, right - cx);
		const taper = smoothstep(0, 26, edgeDist);
		const wave =
			1.05 * Math.sin(cx / 31 + seedOffset) +
			0.62 * Math.cos(cx / 15 + seedOffset * 1.4) +
			0.42 * Math.sin(cx / 64 + seedOffset * 0.6);
		const depth = (maxDepth + wave * 0.62) * taper;
		points.push([cx, baseY - depth]);
	}
	if (points.at(-1)?.[0] !== right) points.push([right, baseY]);

	ctx.save();
	ctx.beginPath();
	ctx.moveTo(left, baseY);
	for (let i = 0; i < points.length; i++) {
		const [px, py] = points[i];
		if (i === 0) ctx.lineTo(px, py);
		else {
			const [prevX, prevY] = points[i - 1];
			ctx.quadraticCurveTo(prevX, prevY, (prevX + px) / 2, (prevY + py) / 2);
		}
	}
	ctx.lineTo(right, baseY);
	ctx.closePath();

	const fill = ctx.createLinearGradient(0, baseY - 8, 0, baseY);
	fill.addColorStop(0, color.drift);
	fill.addColorStop(0.45, color.powder);
	fill.addColorStop(1, color.glow);
	ctx.globalAlpha = dark ? 0.72 : 0.86;
	ctx.fillStyle = fill;
	ctx.fill();

	// Crisp pale-blue top ridge stroke
	ctx.beginPath();
	ctx.moveTo(left + 1, baseY - 0.5);
	for (let i = 1; i < points.length - 1; i++) {
		const [prevX, prevY] = points[i - 1];
		const [px, py] = points[i];
		ctx.quadraticCurveTo(prevX, prevY, (prevX + px) / 2, (prevY + py) / 2);
	}
	ctx.lineTo(right - 1, baseY - 0.5);
	ctx.strokeStyle = color.ink;
	ctx.globalAlpha = dark ? 0.52 : 0.46;
	ctx.lineWidth = 1.05;
	ctx.lineCap = "round";
	ctx.stroke();
	ctx.restore();
}

/** Ambient whole-workbench winter snowfall + matching snowdrift roofs on floating islands.
 *  Attenuates flake opacity softly inside the active editor so code remains razor-crisp. */
export function makeWorkbenchSnow(
	ctx: Pen,
	width: number,
	height: number,
	color: SnowPalette,
	dark: boolean,
	getLayout: () => WorkbenchSnowLayout,
) {
	const random = randomSequence(202612);
	const count = Math.min(68, Math.max(26, Math.round(width / 23)));
	const flakes = Array.from({ length: count }, (_, i) => {
		const roll = random();
		const kind: "dot" | "puff" | "crystal" = roll < 0.54 ? "dot" : roll < 0.8 ? "puff" : "crystal";
		const radius =
			kind === "dot"
				? 1.05 + random() * 0.95
				: kind === "puff"
					? 1.9 + random() * 1.2
					: 3.9 + random() * 2.7;
		return {
			kind,
			x: ((i + 0.1 + random() * 0.8) * width) / count,
			phase: random(),
			speed: kind === "crystal" ? 0.022 + random() * 0.018 : 0.026 + random() * 0.032,
			swayPhase: Math.PI * 2 * random(),
			swayAmp: kind === "crystal" ? 12 + random() * 14 : 6 + random() * 10,
			rot: Math.PI * 2 * random(),
			rotSpeed: (random() < 0.5 ? -1 : 1) * (0.14 + random() * 0.24),
			radius,
			alpha:
				kind === "crystal"
					? (dark ? 0.46 : 0.52) + random() * 0.22
					: kind === "puff"
						? (dark ? 0.34 : 0.4) + random() * 0.2
						: (dark ? 0.38 : 0.44) + random() * 0.24,
			tint: random() < 0.52 ? color.ink : color.frost,
		};
	});

	return (seconds: number) => {
		ctx.clearRect(0, 0, width, height);
		const layout = getLayout();

		// 1. Delicate undulating snowdrift roofs resting atop the floating islands
		for (const island of layout.islands) {
			drawIslandRoofSnow(ctx, island, color, dark);
		}

		// 2. Multi-depth gentle falling snowfall across the entire IDE window
		const ed = layout.editorRect;
		for (const flake of flakes) {
			const t = (seconds * flake.speed + flake.phase) % 1;
			const wave = t * Math.PI * 2 + flake.swayPhase;
			const x = flake.x + Math.sin(wave) * flake.swayAmp;
			const y = -8 + t * (height + 16);
			const edgeFade = Math.min(1, t * 8, (1 - t) * 7);

			// Keep snowfall whisper-soft inside the central code reading area, clearer in TopBar/margins/terminal
			const insideEditor =
				ed !== null &&
				x > ed.x + 12 &&
				x < ed.x + ed.width - 12 &&
				y > ed.y + 12 &&
				y < ed.y + ed.height - 12;
			const alpha = flake.alpha * edgeFade * (insideEditor ? 0.46 : 1);
			if (alpha <= 0.02) continue;

			if (flake.kind === "crystal") {
				drawSnowflakeCrystal(
					ctx,
					x,
					y,
					flake.radius,
					flake.rot + seconds * flake.rotSpeed,
					flake.tint,
					alpha,
				);
			} else if (flake.kind === "puff") {
				ctx.save();
				ctx.fillStyle = dark ? color.glow : color.ink;
				ctx.globalAlpha = alpha * 0.42;
				ctx.beginPath();
				ctx.arc(x, y, flake.radius * 1.45, 0, Math.PI * 2);
				ctx.fill();
				ctx.fillStyle = dark ? color.powder : color.frost;
				ctx.globalAlpha = alpha * 0.72;
				ctx.beginPath();
				ctx.arc(x, y, flake.radius * 0.72, 0, Math.PI * 2);
				ctx.fill();
				ctx.restore();
			} else {
				ctx.save();
				ctx.fillStyle = flake.tint;
				ctx.globalAlpha = alpha;
				ctx.beginPath();
				ctx.arc(x, y, flake.radius, 0, Math.PI * 2);
				ctx.fill();
				ctx.restore();
			}
		}
	};
}
