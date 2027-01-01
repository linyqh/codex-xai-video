import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveCredentials } from "../src/credentials";
import { generateVideoTool } from "../src/tool";
import type { FetchFn } from "../src/xai";

let home: string;
beforeEach(async () => {
	home = await fs.mkdtemp(path.join(os.tmpdir(), "xai-video-"));
});
afterEach(() => fs.rm(home, { recursive: true, force: true }));

const writeConfig = (config: unknown) => fs.writeFile(path.join(home, "xai-video.json"), JSON.stringify(config));

describe("resolveCredentials", () => {
	test("the config file wins over XAI_API_KEY and carries its relay baseUrl", async () => {
		await writeConfig({ baseUrl: "https://relay.example.com/v1", apiKey: "relay-key" });
		const creds = await resolveCredentials({ CODEX_HOME: home, XAI_API_KEY: "env-key" });
		expect(creds).toMatchObject({ provider: "xai-video", baseUrl: "https://relay.example.com/v1" });
		expect(await creds?.getKey()).toBe("relay-key");
	});

	test("a config without apiKey falls back to XAI_API_KEY on the official endpoint", async () => {
		await writeConfig({ baseUrl: "https://relay.example.com/v1" });
		const creds = await resolveCredentials({ CODEX_HOME: home, XAI_API_KEY: "env-key" });
		expect(creds).toMatchObject({ provider: "xai", baseUrl: "https://api.x.ai/v1" });
		expect(await creds?.getKey()).toBe("env-key");
	});

	test("a !command key is re-run after a 401 so a rotated key is picked up", async () => {
		const counter = path.join(home, "n");
		await writeConfig({ apiKey: `!echo x >> ${counter}; echo key-$(wc -l < ${counter} | tr -d ' ')` });
		const creds = await resolveCredentials({ CODEX_HOME: home });
		expect(await creds?.getKey()).toBe("key-1");
		expect(await creds?.getKey()).toBe("key-1");
		expect(await creds?.getKey("key-1")).toBe("key-2");
	});

	test("nothing configured yields no credentials", async () => {
		expect(await resolveCredentials({ CODEX_HOME: home })).toBeUndefined();
	});
});

describe("generateVideoTool", () => {
	const noNetwork: FetchFn = async url => {
		throw new Error(`unexpected request to ${url}`);
	};
	const ctx = () => ({
		env: { CODEX_HOME: home, XAI_API_KEY: "k" },
		run: { fetch: noNetwork, sleep: async () => {} },
	});
	const out = "/nonexistent-xai-video/out.mp4";

	test.each([
		[{ prompt: "cat", output_path: out, duration: 30 }, "duration must be"],
		[{ prompt: "cat" }, "output_path is required"],
		[{ prompt: "cat", output_path: "/tmp/" }, "must name a file"],
		[{ prompt: "cat", output_path: "clips/cat.mp4" }, "must be absolute"],
		[{ prompt: "cat", output_path: out, image: "cat.png" }, "must be absolute"],
		[{ prompt: "cat", output_path: out, image: "/nonexistent-xai-video/cat.png" }, "cannot read image"],
		[{ prompt: "cat", output_path: out, extra: 1 }, "unknown argument"],
	])("refuses %j before submitting", async (args, reason) => {
		const result = await generateVideoTool(args, ctx());
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain(reason);
		expect(result.content[0].text).toContain("Nothing was submitted");
	});

	const first = "https://example.org/open.png";
	const last = "https://example.org/end.jpg";
	const base = "grok-imagine-video";
	const pro = "grok-imagine-video-1.5";
	const refs = (count: number) => Array.from({ length: count }, (_, i) => `https://example.org/${i}.webp`);
	const frame = (timestamp_s: number) => ({ image: first, timestamp_s });

	// Capture the real HTTP payload, then stop before polling or downloading.
	async function submit(options: Record<string, unknown>) {
		const requests: unknown[] = [];
		const fetch: FetchFn = async (_url, init) => {
			requests.push(JSON.parse(String(init?.body)));
			return Response.json({ error: "test relay declined" }, { status: 400 });
		};
		const result = await generateVideoTool(
			{ prompt: "coast", output_path: path.join(home, "out.mp4"), ...options },
			{ ...ctx(), run: { fetch } },
		);
		expect(result.content[0].text).toContain("test relay declined");
		expect(requests).toHaveLength(1);
		return requests[0];
	}

	test("combines local, data and remote images in order without rewriting reference tags", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const file = path.join(home, "海岸.png");
		const data = `data:image/png;base64,${png}`;
		await fs.writeFile(file, Buffer.from(png, "base64"));
		const prompt = "Move from <IMAGE_0> toward <IMAGE_1> with <IMAGE_2>";
		const actual = await submit({
			prompt, image: first, last_frame: file, reference_images: [last, file, data],
			keyframes: [{ image: file, timestamp_s: 2.25 }, frame(4)],
			duration: 6, resolution: "720p", aspect_ratio: "3:2",
		});
		expect(actual).toEqual({
			prompt, model: pro, image: { url: first }, last_frame: { url: data },
			reference_images: [{ url: last }, { url: data }, { url: data }],
			keyframes: [
				{ image: { url: data }, timestamp_s: 2.25 },
				{ image: { url: first }, timestamp_s: 4 },
			],
			duration: 6, resolution: "720p", aspect_ratio: "3:2",
		});
	});

	test("preserves simple calls, supports full HD and respects explicit relay model names", async () => {
		expect(await submit({})).toEqual({ prompt: "coast", model: base });
		expect(await submit({ image: first })).toEqual({ prompt: "coast", model: base, image: { url: first } });
		expect(await submit({ resolution: "1080p" })).toEqual({ prompt: "coast", model: pro, resolution: "1080p" });
		expect(await submit({ image: first, resolution: "1080p" })).toEqual({
			prompt: "coast", model: pro, image: { url: first }, resolution: "1080p",
		});
		expect(await submit({ model: "relay-alias", last_frame: last })).toEqual({
			prompt: "coast", model: "relay-alias", last_frame: { url: last },
		});
	});

	test("allows an ending alone, two endpoints and identical loop endpoints", async () => {
		for (const image of [undefined, first, last]) {
			expect(await submit({ image, last_frame: last })).toEqual({
				prompt: "coast", model: pro, ...(image && { image: { url: image } }), last_frame: { url: last },
			});
		}
	});

	test("keeps the full 14 references on 1.5 and permits 7 for 10 seconds on the base model", async () => {
		for (const [model, count, duration] of [[pro, 14, 15], [base, 7, 10]] as const) {
			const images = refs(count);
			expect(await submit({ reference_images: images, duration, ...(model === base && { model }) })).toEqual({
				prompt: "coast", model, duration, reference_images: images.map(url => ({ url })),
			});
		}
	});

	test("accepts four interior pins without requiring either endpoint", async () => {
		const times = [0.5, 1.25, 3, 7.5];
		expect(await submit({ keyframes: times.map(frame) })).toEqual({
			prompt: "coast", model: pro, keyframes: times.map(timestamp_s => ({ image: { url: first }, timestamp_s })),
		});
	});

	test.each([
		[{ reference_images: [] }, "reference_images"],
		[{ reference_images: refs(15) }, "14"],
		[{ reference_images: first }, "reference_images"],
		[{ reference_images: [first, null] }, "reference_images"],
		[{ reference_images: [first, " "] }, "reference_images"],
		[{ reference_images: [first, "ref.png"] }, "must be absolute"],
		[{ reference_images: ["https://"] }, "invalid image URL"],
		[{ last_frame: "data:image/gif;base64,AAAA" }, "base64 PNG"],
		[{ last_frame: "" }, "last_frame"],
		[{ last_frame: "end.png" }, "must be absolute"],
		[{ last_frame: null }, "last_frame"],
		[{ keyframes: [] }, "keyframes"],
		[{ keyframes: [1, 2, 3, 4, 5].map(frame) }, "1 to 4"],
		[{ keyframes: [null] }, "keyframes[0]"],
		[{ keyframes: [{ image: first }] }, "timestamp_s"],
		[{ keyframes: [{ timestamp_s: 1 }] }, "image"],
		[{ keyframes: [{ ...frame(1), extra: true }] }, "only image"],
		[{ keyframes: [{ image: first, timestamp_s: "1" }] }, "timestamp_s"],
		[{ keyframes: [{ image: "frame.png", timestamp_s: 1 }] }, "must be absolute"],
		[{ keyframes: [frame(0)] }, "between 0 and 8"],
		[{ keyframes: [frame(-1)] }, "timestamp_s"],
		[{ keyframes: [frame(8)] }, "between 0 and 8"],
		[{ keyframes: [frame(4.5)], duration: 4 }, "between 0 and 4"],
		[{ keyframes: [frame(1), frame(2), frame(1.1)] }, "1/3-second"],
		[{ image: first, keyframes: [frame(0.1)] }, "1/3-second"],
		[{ last_frame: last, keyframes: [frame(7.9)] }, "1/3-second"],
		[{ model: base, image: first, reference_images: [last] }, pro],
		[{ model: base, last_frame: last }, pro],
		[{ model: base, keyframes: [frame(1)] }, pro],
		[{ model: base, reference_images: refs(8) }, "7 references"],
		[{ model: base, reference_images: [first], duration: 11 }, "10 seconds"],
		[{ model: `${pro}-lite`, reference_images: [last] }, "does not support"],
		[{ model: base, resolution: "1080p" }, "720p"],
		[{ reference_images: [first], resolution: "1080p" }, "720p"],
		[{ last_frame: last, resolution: "1080p" }, "720p"],
		[{ keyframes: [frame(1)], resolution: "1080p" }, "720p"],
	])("prevents a billed request for %j", async (options, reason) => {
		let calls = 0;
		const result = await generateVideoTool(
			{ prompt: "coast", output_path: out, ...options },
			{ ...ctx(), run: { fetch: async () => { calls++; return new Response(null, { status: 400 }); } } },
		);
		expect(calls).toBe(0);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain(reason);
		expect(result.content[0].text).toContain("Nothing was submitted");
	});

	test("missing credentials name the config file and env var", async () => {
		const result = await generateVideoTool({ prompt: "cat", output_path: out }, { ...ctx(), env: { CODEX_HOME: home } });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("XAI_API_KEY");
	});

	test("saves the video at the absolute output path, creating parent folders", async () => {
		const fetchFn: FetchFn = async (url, init) => {
			if (init?.method === "POST") return Response.json({ request_id: "job/1" });
			if (url.endsWith("/videos/job%2F1")) return Response.json({ status: "done", video: { url: "https://cdn.test/v.mp4" } });
			return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "video/mp4" } });
		};
		const result = await generateVideoTool(
			{ prompt: "cat", output_path: path.join(home, "clips/cat.mp4") },
			{ ...ctx(), run: { fetch: fetchFn, sleep: async () => {} } },
		);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toContain(`Saved to ${path.join(home, "clips/cat.mp4")}`);
		expect([...(await fs.readFile(path.join(home, "clips/cat.mp4")))]).toEqual([1, 2, 3]);
	});
});
