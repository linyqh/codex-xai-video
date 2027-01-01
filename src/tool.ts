import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { configPath, resolveCredentials } from "./credentials";
import { generateXaiVideo, sanitizeMessage, type RunOptions, type VideoRequest, type XaiCredentials } from "./xai";

const DEFAULT_MODEL = "grok-imagine-video";
const PRO_MODEL = "grok-imagine-video-1.5";
const LITE_MODEL = "grok-imagine-video-1.5-lite";
const DEFAULT_DURATION = 8;
const MAX_REFERENCES = 14;
const MAX_KEYFRAMES = 4;
const IMAGE_SOURCE = { type: "string", minLength: 1 } as const;
const ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"];
const RESOLUTIONS = ["480p", "720p", "1080p"];

export const TOOL_NAME = "xai_generate_video";

export const TOOL_DEFINITION = {
	name: TOOL_NAME,
	title: "xAI Video",
	description: [
		"Generate a short video with xAI Grok Imagine and save it as an MP4 file.",
		"Each call submits a paid generation job (billed per output second); call it once per requested video and never retry a call that reported a job id.",
		"Use image for the first frame, last_frame for the end, keyframes for timed images and reference_images for visual guidance. These can be combined.",
		"References, last_frame or keyframes default to grok-imagine-video-1.5 at up to 720p. Only text or a first frame alone supports 1080p.",
		"Every image accepts a public URL, base64 data URL or local PNG/JPEG/WebP file. Local images and output_path must use absolute paths or ~/.",
		"Generation usually takes 20 seconds to a few minutes.",
	].join("\n"),
	inputSchema: {
		type: "object",
		properties: {
			prompt: { type: "string", minLength: 1, description: "Describe the scene, motion and camera direction." },
			image: { ...IMAGE_SOURCE, description: "Pin the opening frame. With references, this takes <IMAGE_0>." },
			last_frame: { ...IMAGE_SOURCE, description: "Pin the closing frame. Use the same image as the opening for a loop." },
			reference_images: {
				type: "array",
				items: IMAGE_SOURCE,
				minItems: 1,
				maxItems: MAX_REFERENCES,
				description: "Ordered references: use <IMAGE_0>, <IMAGE_1>, ... in prompt. Start at <IMAGE_1> when image is set.",
			},
			keyframes: {
				type: "array",
				minItems: 1,
				maxItems: MAX_KEYFRAMES,
				description: "Pin images strictly inside the clip in distinct 1/3-second slots.",
				items: {
					type: "object",
					properties: { image: IMAGE_SOURCE, timestamp_s: { type: "number", exclusiveMinimum: 0 } },
					required: ["image", "timestamp_s"],
					additionalProperties: false,
				},
			},
			duration: { type: "integer", minimum: 1, maximum: 15, description: "Length in whole seconds (1-15, default 8)." },
			aspect_ratio: { type: "string", enum: ASPECT_RATIOS },
			resolution: { type: "string", enum: RESOLUTIONS },
			model: {
				type: "string",
				minLength: 1,
				description: `Defaults to ${DEFAULT_MODEL}, or ${PRO_MODEL} for references, frame controls or 1080p.`,
			},
			output_path: {
				type: "string",
				description: "Absolute path (or ~/...) of the MP4 to write; missing parent folders are created.",
			},
		},
		required: ["prompt", "output_path"],
		additionalProperties: false,
	},
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
} as const;

export interface ToolResult {
	content: { type: "text"; text: string }[];
	isError?: boolean;
}

export interface ToolContext {
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	progress?: (message: string) => void;
	/** Test seam for the xAI client. */
	run?: Pick<RunOptions, "fetch" | "sleep">;
	credentials?: XaiCredentials;
}

interface VideoArgs {
	prompt: string;
	image?: string;
	last_frame?: string;
	reference_images?: string[];
	keyframes?: { image: string; timestamp_s: number }[];
	duration?: number;
	aspect_ratio?: string;
	resolution?: string;
	model?: string;
	output_path: string;
}

function textResult(text: string, isError = false): ToolResult {
	return { content: [{ type: "text", text }], ...(isError && { isError: true }) };
}

function rejected(message: string): ToolResult {
	return textResult(`${message} Nothing was submitted.`, true);
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function validateKeyframes(args: Record<string, unknown>, duration: number): string | undefined {
	const frames = args.keyframes;
	if (frames === undefined) return;
	if (!Array.isArray(frames) || !frames.length || frames.length > MAX_KEYFRAMES) {
		return `keyframes must contain 1 to ${MAX_KEYFRAMES} images with timestamps.`;
	}
	// xAI rounds times to thirds of a second, including pinned endpoints.
	const slots = new Set<number>();
	if (args.image !== undefined) slots.add(0);
	if (args.last_frame !== undefined) slots.add(duration * 3);
	for (const [i, frame] of frames.entries()) {
		if (!frame || typeof frame !== "object" || Array.isArray(frame) || !nonEmptyString(frame.image) ||
			Object.keys(frame).some(key => key !== "image" && key !== "timestamp_s")) {
			return `keyframes[${i}] must contain only image and timestamp_s.`;
		}
		const time = frame.timestamp_s;
		if (typeof time !== "number" || !(time > 0 && time < duration)) {
			return `keyframes[${i}].timestamp_s must be a number strictly between 0 and ${duration}.`;
		}
		const slot = Math.round(time * 3);
		if (slots.has(slot)) return `keyframes[${i}] conflicts with another frame in the same 1/3-second slot.`;
		slots.add(slot);
	}
}

/** MCP clients are not required to enforce inputSchema, so arguments are checked here before anything bills. */
function parseArgs(raw: unknown): VideoArgs | string {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "arguments must be an object.";
	const args = raw as Record<string, unknown>;
	const unknown = Object.keys(args).filter(key => !Object.hasOwn(TOOL_DEFINITION.inputSchema.properties, key));
	if (unknown.length > 0) return `unknown argument(s): ${unknown.join(", ")}.`;
	if (!nonEmptyString(args.prompt)) return "prompt must be a non-empty string.";
	if (typeof args.output_path !== "string") return "output_path is required: an absolute path for the MP4.";
	for (const key of ["image", "last_frame", "model", "aspect_ratio", "resolution"]) {
		if (args[key] !== undefined && !nonEmptyString(args[key])) return `${key} must be a non-empty string.`;
	}
	const { duration = DEFAULT_DURATION, aspect_ratio, resolution, reference_images: references } = args;
	if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 1 || duration > 15) {
		return "duration must be a whole number of seconds from 1 to 15.";
	}
	if (aspect_ratio !== undefined && !ASPECT_RATIOS.includes(aspect_ratio as string)) {
		return `aspect_ratio must be one of ${ASPECT_RATIOS.join(", ")}.`;
	}
	if (resolution !== undefined && !RESOLUTIONS.includes(resolution as string)) {
		return `resolution must be one of ${RESOLUTIONS.join(", ")}.`;
	}
	if (references !== undefined && (!Array.isArray(references) || !references.length ||
		references.length > MAX_REFERENCES || !references.every(nonEmptyString))) {
		return `reference_images must contain 1 to ${MAX_REFERENCES} non-empty image strings.`;
	}
	const frameError = validateKeyframes(args, duration);
	if (frameError) return frameError;
	return args as unknown as VideoArgs;
}

function selectModel(args: VideoArgs): string {
	const { image, last_frame, keyframes, reference_images, resolution, duration = DEFAULT_DURATION } = args;
	const referenceMode = reference_images || last_frame || keyframes;
	const model = args.model ?? (referenceMode || resolution === "1080p" ? PRO_MODEL : DEFAULT_MODEL);
	if (resolution === "1080p" && (referenceMode || model === DEFAULT_MODEL)) {
		throw new Error("1080p requires text or a first frame alone on a 1.5 model; choose 720p instead");
	}
	if (referenceMode && model === LITE_MODEL) {
		throw new Error(`${LITE_MODEL} does not support reference mode; use ${PRO_MODEL}`);
	}
	if (model === DEFAULT_MODEL && referenceMode) {
		if (image || last_frame || keyframes) throw new Error(`Pinning frames in reference mode requires ${PRO_MODEL}`);
		if ((reference_images?.length ?? 0) > 7 || duration > 10) {
			throw new Error(`${DEFAULT_MODEL} supports at most 7 references and 10 seconds in reference mode; use ${PRO_MODEL}`);
		}
	}
	return model;
}

/** Returns undefined for relative paths: the server's own cwd is the plugin folder, not the session's. */
function absolutePath(input: string): string | undefined {
	if (input === "~" || input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
	return path.isAbsolute(input) ? path.normalize(input) : undefined;
}

function sniffImageMime(bytes: Uint8Array): string | undefined {
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
	if (bytes.length >= 12 && tag(0) === "RIFF" && tag(8) === "WEBP") return "image/webp";
	return undefined;
}

/** Remote images go directly to xAI; local files are inlined. */
async function resolveImage(input: string): Promise<string> {
	if (/^https?:\/\//i.test(input)) {
		if (!URL.canParse(input)) throw new Error("invalid image URL");
		return input;
	}
	if (input.startsWith("data:")) {
		if (/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(input)) return input;
		throw new Error("image data URLs must be base64 PNG, JPEG, or WebP");
	}
	const file = absolutePath(input);
	if (!file) throw new Error(`image path must be absolute (or start with ~/), got ${input}`);
	let bytes: Buffer;
	try {
		bytes = await fs.readFile(file);
	} catch (error) {
		throw new Error(`cannot read image ${file}: ${sanitizeMessage(String(error))}`);
	}
	const mime = sniffImageMime(bytes);
	if (!mime) throw new Error(`image ${file} is not a PNG, JPEG, or WebP file`);
	return `data:${mime};base64,${bytes.toString("base64")}`;
}

async function prepareRequest(args: VideoArgs): Promise<VideoRequest> {
	const request: VideoRequest = {
		model: selectModel(args),
		prompt: args.prompt,
		duration: args.duration,
		aspectRatio: args.aspect_ratio,
		resolution: args.resolution,
	};
	// Encode each local image once per job, without buffering all raw files concurrently.
	let images: Map<string, string> | undefined;
	async function resolve(source: string): Promise<string> {
		const cached = images?.get(source);
		if (cached) return cached;
		const url = await resolveImage(source);
		(images ??= new Map()).set(source, url);
		return url;
	}
	if (args.image) request.imageUrl = await resolve(args.image);
	if (args.last_frame) request.lastFrameUrl = await resolve(args.last_frame);
	if (args.reference_images) {
		request.referenceImageUrls = [];
		for (const source of args.reference_images) request.referenceImageUrls.push(await resolve(source));
	}
	if (args.keyframes) {
		request.keyframes = [];
		for (const frame of args.keyframes) {
			request.keyframes.push({ imageUrl: await resolve(frame.image), timestampS: frame.timestamp_s });
		}
	}
	return request;
}

export async function generateVideoTool(rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
	const args = parseArgs(rawArgs);
	if (typeof args === "string") return rejected(args);

	if (args.output_path.trim() === "" || /[/\\]$/.test(args.output_path)) {
		return rejected("output_path must name a file, not a directory.");
	}
	const target = absolutePath(args.output_path);
	if (!target) return rejected(`output_path must be absolute (or start with ~/), got ${args.output_path}.`);
	const existing = await fs.stat(target).catch(() => undefined);
	if (existing?.isDirectory()) return rejected(`output_path ${target} is a directory.`);

	let request: VideoRequest;
	try {
		request = await prepareRequest(args);
	} catch (error) {
		return rejected(`${(error as Error).message}.`);
	}

	let credentials = ctx.credentials;
	try {
		credentials ??= await resolveCredentials(ctx.env, ctx.signal);
	} catch (error) {
		return rejected(`xAI credentials could not be loaded: ${(error as Error).message}.`);
	}
	if (!credentials) {
		return rejected(
			`No xAI credentials are configured: set apiKey in ${configPath(ctx.env)} or export XAI_API_KEY.`,
		);
	}

	const startedAt = Date.now();
	const outcome = await generateXaiVideo(credentials, request, {
		...ctx.run,
		signal: ctx.signal,
		onSubmitted: jobId => ctx.progress?.(`xAI job ${jobId} submitted; generating…`),
		onProgress: (jobId, status, elapsedMs) =>
			ctx.progress?.(`xAI job ${jobId}: ${sanitizeMessage(status)} (${Math.round(elapsedMs / 1000)}s)`),
	});

	if (outcome.kind === "not-submitted") return textResult(`${outcome.message} No job was created.`, true);
	const cost = outcome.costUsd === undefined ? "" : ` Cost: $${outcome.costUsd.toFixed(4)}.`;
	if (outcome.kind === "job-failed") {
		const recovery = outcome.videoUrl ? ` The video is still downloadable at ${outcome.videoUrl}` : "";
		return textResult(
			`xAI job ${outcome.jobId} did not produce a saved video: ${outcome.message}${recovery}${cost} It was not resubmitted, to avoid a second charge.`,
			true,
		);
	}

	try {
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.writeFile(target, outcome.video);
	} catch (error) {
		const reason = sanitizeMessage(String(error)).replaceAll(os.homedir(), "~");
		return textResult(
			`xAI job ${outcome.jobId} finished but writing ${target} failed (${reason}). The video is still downloadable at ${outcome.videoUrl}${cost}`,
			true,
		);
	}
	const seconds = Math.round((Date.now() - startedAt) / 1000);
	const megabytes = (outcome.video.byteLength / 1_048_576).toFixed(1);
	return textResult(
		`Generated video with ${credentials.provider}/${request.model} (job ${outcome.jobId}) in ${seconds}s. Saved to ${target} (${megabytes} MB, ${outcome.contentType}).${cost}`,
	);
}
