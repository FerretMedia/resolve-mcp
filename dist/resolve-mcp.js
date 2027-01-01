#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { execFile, execFileSync, spawn } from "node:child_process";
import * as os from "node:os";
// ../gimp-mcp/src/mcp.ts
const MIME = {
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png"
};
function imageContent(file) {
	const mimeType = MIME[path.extname(file).toLowerCase()];
	if (!mimeType || !fs.existsSync(file)) return [];
	return [{
		type: "image",
		data: fs.readFileSync(file).toString("base64"),
		mimeType
	}];
}
/** Serves the tools until input ends, which is when the agent goes away; resolves then. */
function serveMcp(server, input = process.stdin, output = process.stdout) {
	const send = (message) => output.write(`${JSON.stringify({
		jsonrpc: "2.0",
		...message
	})}\n`);
	async function call(name, input) {
		if (typeof name !== "string" || !server.tools.some((tool) => tool.name === name)) return {
			text: `Unknown tool ${String(name)}.`,
			isError: true
		};
		try {
			return await server.call(name, input);
		} catch (error) {
			return {
				text: error instanceof Error ? error.message : String(error),
				isError: true
			};
		}
	}
	async function handle(message) {
		if (message.id === void 0) return;
		switch (message.method) {
			case "initialize":
				send({
					id: message.id,
					result: {
						protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: {
							name: server.name,
							version: server.version
						},
						...server.instructions ? { instructions: server.instructions } : {}
					}
				});
				break;
			case "ping":
				send({
					id: message.id,
					result: {}
				});
				break;
			case "tools/list":
				send({
					id: message.id,
					result: { tools: server.tools }
				});
				break;
			case "tools/call": {
				const { text, isError, images = [] } = await call(message.params?.name, message.params?.arguments ?? {});
				send({
					id: message.id,
					result: {
						content: [{
							type: "text",
							text
						}, ...images.flatMap(imageContent)],
						isError
					}
				});
				break;
			}
			default: send({
				id: message.id,
				error: {
					code: -32601,
					message: `Method not found: ${message.method}`
				}
			});
		}
	}
	const lines = createInterface({ input });
	lines.on("line", (line) => {
		if (!line.trim()) return;
		try {
			handle(JSON.parse(line));
		} catch {
			send({
				id: null,
				error: {
					code: -32700,
					message: "Parse error"
				}
			});
		}
	});
	return new Promise((resolve) => lines.once("close", resolve));
}
// src/backups.ts
/** Where a project's backups go, in its working folder. Kept out of the edit history. */
const BACKUPS_DIR = "backups";
const pad = (n) => String(n).padStart(2, "0");
const fileStamp = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
function backupsFolder(dir) {
	const backups = path.join(dir, BACKUPS_DIR);
	fs.mkdirSync(backups, { recursive: true });
	const ignore = path.join(backups, ".gitignore");
	if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
	return backups;
}
/** Exports the open Resolve project into the folder's backups/, and keeps the newest KEEP_BACKUPS. */
async function backupProject(connection, dir, now = /* @__PURE__ */ new Date()) {
	const backups = backupsFolder(dir);
	const { file } = await connection.runScript("backup_project", {
		dir: backups.replaceAll("\\", "/"),
		stamp: fileStamp(now)
	}, 60);
	if (!fs.existsSync(file)) throw new Error(`Resolve said it exported the project, but there is no ${file}.`);
	pruneBackups(backups);
	return path.relative(dir, file);
}
function pruneBackups(backups) {
	const files = fs.readdirSync(backups).filter((name) => name.endsWith(".drp")).map((name) => ({
		file: path.join(backups, name),
		time: fs.statSync(path.join(backups, name)).mtimeMs
	})).sort((a, b) => b.time - a.time);
	for (const { file } of files.slice(30)) fs.rmSync(file, { force: true });
}
// src/program.ts
function parseProcesses(output, platform) {
	const rows = platform === "win32" ? /^"(?<program>[^"]+)","(?<pid>\d+)",/gm : /^ *(?<pid>\d+) +(?<program>.*\S)/gm;
	const pids = /* @__PURE__ */ new Map();
	for (const { groups } of output.matchAll(rows)) pids.set(path.posix.basename(groups.program).toLowerCase().replace(/\.exe$/, ""), Number(groups.pid));
	if (!pids.size) throw new Error("no processes listed");
	return {
		resolve: pids.get("resolve") ?? null,
		scriptServer: pids.has("fuscript")
	};
}
const unavailable = (what, error) => new ResolveError("unavailable", `${what} (${error instanceof Error ? error.message : String(error)}). Start Resolve yourself, then try again.`);
function resolveProcesses() {
	const [command, args] = process.platform === "win32" ? ["tasklist.exe", [
		"/nh",
		"/fo",
		"csv"
	]] : ["ps", [
		"-A",
		"-ww",
		"-o",
		"pid=,comm="
	]];
	return new Promise((resolve, reject) => {
		execFile(command, args, {
			windowsHide: true,
			timeout: 1e4,
			maxBuffer: 8388608
		}, (error, stdout) => {
			try {
				if (error) throw error;
				resolve(parseProcesses(stdout, process.platform));
			} catch (problem) {
				reject(unavailable("Linker-Edit can't see whether Resolve is running", problem));
			}
		});
	});
}
function isAlive(pid) {
	try {
		return process.kill(pid, 0);
	} catch (error) {
		return error.code === "EPERM";
	}
}
// src/boot.ts
const SETTLE_MS = 2e3;
const CONNECT_ANYWAY_MS = 9e4;
const NO_ANSWER = /DaVinci Resolve is not running|Script timed out/;
function createBootGuard({ processes = resolveProcesses, alive = isAlive } = {}) {
	let resolve = null;
	let answeredBy = null;
	let booting = null;
	async function look() {
		const seen = await processes().catch(() => null);
		resolve = seen?.resolve ?? null;
		if (seen && (seen.scriptServer || !seen.resolve)) booting = null;
		if (seen?.resolve && !seen.scriptServer && booting?.resolve !== seen.resolve) booting = {
			resolve: seen.resolve,
			since: Date.now()
		};
		return seen;
	}
	async function mayConnect() {
		if (answeredBy !== null && alive(answeredBy)) return true;
		const seen = await look();
		if (seen?.resolve && seen.scriptServer) {
			await new Promise((done) => setTimeout(done, SETTLE_MS));
			await look();
		}
		return booting === null || Date.now() - booting.since >= CONNECT_ANYWAY_MS;
	}
	return {
		/** Runs a call to one of ResolveMCP's tools. While Resolve boots, it answers as if Resolve isn't running instead. */
		async call(tool, connect) {
			if (!await mayConnect()) {
				if (tool === "get_resolve_status") return JSON.stringify({ running: false });
				throw new ResolveError("error", "DaVinci Resolve isn't running.");
			}
			answeredBy = null;
			const text = await connect();
			if (tool === "get_resolve_status" ? /"running":\s*true/.test(text) : tool === "run_script" && !NO_ANSWER.test(text)) answeredBy = resolve;
			return text;
		},
		/** The MCP server that got the answers is gone. */
		forget() {
			answeredBy = null;
		}
	};
}
// src/clipStarts.ts
/** Past this many clips at once a script gains little from their places, and gets longer by them. */
const MOST_CLIPS = 100;
/** Clips remembered before starting over, so a long session doesn't grow without end. */
const MOST_REMEMBERED = 1e5;
/** runScript, remembering where the clips in each result start and passing it on as ARGS["starts"] for those in args. */
function rememberingClipStarts(run) {
	const starts = /* @__PURE__ */ new Map();
	function learn(value) {
		if (typeof value !== "object" || value === null) return;
		const { id, start } = value;
		if (typeof id === "string" && typeof start === "number") {
			if (starts.size >= MOST_REMEMBERED) starts.clear();
			starts.set(id, start);
		}
		for (const child of Object.values(value)) learn(child);
	}
	function* known(value) {
		if (typeof value === "string") {
			const start = starts.get(value);
			if (start !== void 0) yield [value, start];
		} else if (typeof value === "object" && value !== null) for (const child of Object.values(value)) yield* known(child);
	}
	return async (name, args, timeoutSeconds) => {
		const seen = Object.fromEntries(known(args));
		const result = await run(name, Object.keys(seen).length > 0 && Object.keys(seen).length <= MOST_CLIPS ? {
			...args,
			starts: seen
		} : args, timeoutSeconds);
		learn(result);
		return result;
	};
}
// src/locate.ts
const MAC_PATHS = ["/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Applications/ResolveMCP", "/Applications/DaVinci Resolve Studio.app/Contents/Applications/ResolveMCP"];
const LINUX_PATH = "/opt/resolve/bin/ResolveMCP";
/** Resolve's install folder from the .drp file association, for installs outside Program Files. */
function windowsInstallDir() {
	try {
		const out = execFileSync("reg.exe", [
			"query",
			"HKCR\\ResolveDrpFile\\shell\\open\\command",
			"/ve"
		], {
			encoding: "utf8",
			timeout: 1e4,
			windowsHide: true
		});
		const exe = /REG_SZ\s+"([^"]+)"/.exec(out)?.[1];
		return exe ? path.dirname(exe) : null;
	} catch {
		return null;
	}
}
/** The ResolveMCP program, or null when this Resolve doesn't have one (not installed, or older than 21.1.2). */
function findResolveMcp({ platform = process.platform, env = process.env, exists = fs.existsSync, installDir = windowsInstallDir } = {}) {
	if (platform === "win32") {
		const programFiles = env.ProgramFiles ?? "C:\\Program Files";
		const usual = path.win32.join(programFiles, "Blackmagic Design", "DaVinci Resolve", "ResolveMCP.exe");
		if (exists(usual)) return usual;
		const dir = installDir();
		const registered = dir ? path.win32.join(dir, "ResolveMCP.exe") : null;
		return registered && exists(registered) ? registered : null;
	}
	if (platform === "darwin") return MAC_PATHS.find((file) => exists(file)) ?? null;
	return exists(LINUX_PATH) ? LINUX_PATH : null;
}
const MISSING_RESOLVE_MCP = "Linker-Edit drives Resolve through the MCP server that comes with DaVinci Resolve Studio 21.1.2 and newer, and can't find it. Install or update DaVinci Resolve Studio, then refresh.";
// src/connection.ts
/** Resolve's MCP server stops a script after this many seconds, its maximum. */
const MAX_SCRIPT_SECONDS = 60;
var ResolveError = class extends Error {
	kind;
	constructor(kind, message) {
		super(message);
		this.name = "ResolveError";
		this.kind = kind;
	}
};
const SCRIPTS_DIR = path.join(import.meta.dirname, "scripts");
const scriptCache = /* @__PURE__ */ new Map();
function scriptFile(name) {
	let text = scriptCache.get(name);
	if (text === void 0) {
		if (!/^[a-z_]+$/.test(name)) throw new Error(`Bad script name ${name}.`);
		text = fs.readFileSync(path.join(SCRIPTS_DIR, `${name}.py`), "utf8");
		scriptCache.set(name, text);
	}
	return text;
}
/** The script ResolveMCP runs: ARGS, the shared helpers, and the script itself. */
function scriptSource(name, args = {}) {
	const parts = [
		"common",
		...[
			"list_projects",
			"open_project",
			"create_project",
			"export_project",
			"backup_project"
		].includes(name) ? ["projects_common"] : [],
		name
	];
	const json = JSON.stringify(args ?? {}).replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
	return [`import json\nARGS = json.loads(${JSON.stringify(json)})`, ...parts.map(scriptFile)].join("\n\n");
}
/** run_script's text: {"result": …} on success, {"error": traceback} on failure, plus any printed "output". */
function parseScriptResult(text) {
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		throw scriptError(text);
	}
	if (body && typeof body === "object" && "error" in body) throw scriptError(String(body.error));
	return body?.result ?? null;
}
function scriptError(text) {
	const trimmed = text.trim();
	if (/^Script timed out/i.test(trimmed)) return new ResolveError("timeout", trimmed);
	const last = trimmed.split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? trimmed;
	if (/DaVinci Resolve is not running/.test(last)) return new ResolveError("error", "DaVinci Resolve isn't running.");
	const refused = /^Refused: (.*)$/.exec(last);
	if (refused) return new ResolveError("refused", refused[1]);
	return new ResolveError("error", last || "Resolve's script failed without saying why.");
}
function createResolveConnection({ command, args = [], processes, alive }) {
	const boot = createBootGuard({
		processes,
		alive
	});
	let child = null;
	let ready = null;
	let nextId = 0;
	const pending = /* @__PURE__ */ new Map();
	let queue = Promise.resolve();
	function reset(reason) {
		const dead = child;
		child = null;
		ready = null;
		boot.forget();
		dead?.kill();
		for (const [id, waiter] of pending) {
			pending.delete(id);
			waiter.reject(new ResolveError("unavailable", reason));
		}
	}
	function request(method, params, timeoutMs) {
		const proc = child;
		if (!proc?.stdin) return Promise.reject(new ResolveError("unavailable", "Resolve's MCP server isn't running."));
		const id = ++nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new ResolveError("unavailable", "Resolve didn't answer in time. Is a dialog open in Resolve?"));
				reset("Resolve didn't answer in time.");
			}, timeoutMs);
			pending.set(id, {
				resolve: (response) => {
					clearTimeout(timer);
					resolve(response);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				}
			});
			proc.stdin.write(`${JSON.stringify({
				jsonrpc: "2.0",
				id,
				method,
				params
			})}\n`);
		});
	}
	function start(command) {
		ready ??= (async () => {
			const spawned = spawn(command, args, {
				stdio: [
					"pipe",
					"pipe",
					"pipe"
				],
				windowsHide: true
			});
			child = spawned;
			let stderr = "";
			spawned.stderr?.on("data", (chunk) => stderr = (stderr + chunk.toString()).slice(-2e3));
			spawned.on("error", (error) => {
				if (child === spawned) reset(`Couldn't start Resolve's MCP server: ${error.message}`);
			});
			spawned.on("exit", (code) => {
				const detail = stderr.trim().split("\n").at(-1);
				if (child === spawned) reset(`Resolve's MCP server stopped (exit ${code})${detail ? `: ${detail}` : "."}`);
			});
			createInterface({ input: spawned.stdout }).on("line", (line) => {
				let message;
				try {
					message = JSON.parse(line);
				} catch {
					return;
				}
				if (typeof message.id !== "number") return;
				const waiter = pending.get(message.id);
				pending.delete(message.id);
				waiter?.resolve(message);
			});
			await request("initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: {
					name: "linker-edit",
					version: "1"
				}
			}, 3e4);
			spawned.stdin.write(`${JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/initialized"
			})}\n`);
			if (!(await request("tools/list", {}, 3e4)).result?.tools?.some((tool) => tool.name === "run_script")) throw new ResolveError("unavailable", "This Resolve's MCP server has no run_script tool. Update DaVinci Resolve Studio.");
		})();
		ready.catch(() => reset("Resolve's MCP server didn't start."));
		return ready;
	}
	async function callNow(command, name, args, timeoutMs) {
		await start(command);
		const response = await request("tools/call", {
			name,
			arguments: args
		}, timeoutMs);
		if (response.error) throw new ResolveError("error", response.error.message ?? `Resolve's ${name} failed.`);
		const text = (response.result?.content ?? []).map((part) => part.type === "text" ? part.text ?? "" : `[${part.type}]`).join("\n");
		if (response.result?.isError) throw new ResolveError("error", text || `Resolve's ${name} failed.`);
		return text;
	}
	function callTool(name, args = {}, timeoutMs = 3e4) {
		if (!command) return Promise.reject(new ResolveError("unavailable", MISSING_RESOLVE_MCP));
		const call = queue.then(() => boot.call(name, () => callNow(command, name, args, timeoutMs)));
		queue = call.catch(() => {});
		return call;
	}
	return {
		command,
		callTool,
		runScript: rememberingClipStarts(async (name, args, timeoutSeconds = 30) => {
			const seconds = Math.min(Math.max(1, Math.round(timeoutSeconds)), MAX_SCRIPT_SECONDS);
			return parseScriptResult(await callTool("run_script", {
				script: scriptSource(name, args),
				timeout: seconds
			}, (seconds + 20) * 1e3));
		}),
		close: () => reset("Linker-Edit closed the connection.")
	};
}
// src/loudness.ts
function run$1(ffmpeg, args, signal) {
	return new Promise((resolve) => {
		execFile(ffmpeg, args, {
			windowsHide: true,
			timeout: 18e5,
			maxBuffer: 268435456,
			signal
		}, (error, _stdout, stderr) => resolve({
			code: error ? error.code ?? 1 : 0,
			log: String(stderr)
		}));
	});
}
const round$4 = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;
/** Integrated loudness, loudness range and true peak, from the summary ffmpeg's ebur128 ends its log with. */
function parseLoudness(log) {
	const value = (pattern) => {
		const match = pattern.exec(log);
		return match && Number.isFinite(Number(match[1])) ? Number(match[1]) : null;
	};
	return {
		loudness: value(/Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+) LUFS/),
		range: value(/Loudness range:\s*\n\s*LRA:\s*(-?[\d.]+) LU/),
		peak: value(/True peak:\s*\n\s*Peak:\s*(-?[\d.]+) dBFS/)
	};
}
const METER = "ebur128=framelog=verbose:peak=true";
async function measureLoudness(ffmpeg, file, filter, signal) {
	const { code, log } = await run$1(ffmpeg, [
		"-hide_banner",
		"-nostats",
		"-i",
		file,
		"-map",
		"0:a:0",
		"-af",
		filter,
		"-f",
		"null",
		"-"
	], signal);
	if (signal?.aborted) throw new Error("Stopped.");
	if (code !== 0) throw new Error(`ffmpeg couldn't measure the sound of ${file}: ${log.trim().split("\n").at(-1) ?? ""}`);
	const { loudness, range, peak } = parseLoudness(log);
	return {
		log,
		loudness: {
			lufs: loudness,
			true_peak: peak,
			range_lu: range
		}
	};
}
/** The JSON loudnorm prints last. */
const loudnorm = (log) => JSON.parse([...log.matchAll(/\{\s*"input_i"[^}]*\}/g)].at(-1)?.[0] ?? "null");
const ENCODERS = {
	mp3: "libmp3lame",
	opus: "libopus",
	vorbis: "libvorbis"
};
const TOLERANCE_LU = .5;
const TRIES = 4;
/**
* Makes a file meet a loudness target, which Resolve can't: measures it, evens out its first audio stream with
* ffmpeg's loudnorm from what it measured (one gain change when that keeps true peaks under the target, a limiter
* otherwise), and measures the result. The picture and any other streams are copied untouched; the sound is encoded
* again in its own codec, and replaces the file.
*/
async function normalizeLoudness(ffmpeg, file, target, signal) {
	const first = await measureLoudness(ffmpeg, file, `${METER},loudnorm=I=${target.lufs}:TP=${target.true_peak}:print_format=json`, signal);
	const measured = loudnorm(first.log);
	const input = first.log.split(/\nOutput #0|\nStream mapping:/)[0] ?? "";
	const audio = /Stream #\d+:\d+[^\n]*: Audio: (\w+)[^\n]*?, (\d+) Hz/.exec(input);
	if (!measured || !audio) throw new Error(`ffmpeg couldn't measure the sound of ${file}.`);
	const [, codec, rate] = audio;
	const range = Math.min(50, Math.max(7, Math.ceil(Number(measured.input_lra))));
	const parsed = /^(.*)(\.[^.]+)$/.exec(file);
	const temp = parsed ? `${parsed[1]}.loudness${parsed[2]}` : `${file}.loudness`;
	try {
		let aim = target.lufs;
		let ceiling = target.true_peak;
		let after = first.loudness;
		let normalization = null;
		for (let tries = 0; tries < TRIES; tries += 1) {
			const filter = [`loudnorm=I=${aim}:TP=${ceiling}:LRA=${range}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}`, `measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:print_format=json`].join(":");
			const encoded = await run$1(ffmpeg, [
				"-hide_banner",
				"-nostats",
				"-y",
				"-i",
				file,
				"-map",
				"0",
				"-map",
				"-0:d?",
				"-c",
				"copy",
				"-c:a:0",
				ENCODERS[codec] ?? codec,
				.../^(pcm_|flac|alac)/.test(codec) ? [] : ["-b:a:0", "320k"],
				"-filter:a:0",
				filter,
				"-ar:a:0",
				rate,
				temp
			], signal);
			if (signal?.aborted) throw new Error("Stopped.");
			if (encoded.code !== 0) throw new Error(`ffmpeg couldn't change the loudness of ${file}: ${encoded.log.trim().split("\n").at(-1) ?? ""}`);
			after = (await measureLoudness(ffmpeg, temp, METER, signal)).loudness;
			normalization = loudnorm(encoded.log)?.normalization_type ?? null;
			const missed = normalization === "dynamic" ? target.lufs - (after.lufs ?? target.lufs) : 0;
			const over = Math.max(0, (after.true_peak ?? target.true_peak) - target.true_peak);
			if (Math.abs(missed) <= TOLERANCE_LU && over === 0) break;
			aim = Math.min(-5, round$4(aim + missed, 2));
			ceiling = Math.max(-9, round$4(ceiling - over, 2));
		}
		fs.renameSync(temp, file);
		return {
			target,
			before: first.loudness,
			after,
			normalization
		};
	} finally {
		fs.rmSync(temp, { force: true });
	}
}
// src/media.ts
function ffmpegOnPath() {
	const names = process.platform === "win32" ? ["ffmpeg.exe", "ffmpeg"] : ["ffmpeg"];
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		const found = dir && names.map((name) => path.join(dir, name)).find((file) => fs.existsSync(file));
		if (found) return found;
	}
	throw new Error("This needs ffmpeg, and there is none on this computer's PATH. Install ffmpeg (https://ffmpeg.org/download.html) so it's on the PATH, then start your agent again.");
}
function run(ffmpeg, args, timeout = 6e5) {
	return new Promise((resolve) => {
		execFile(ffmpeg, args, {
			windowsHide: true,
			timeout,
			maxBuffer: 67108864
		}, (error, _stdout, stderr) => resolve({
			code: error ? error.code ?? 1 : 0,
			stderr: String(stderr)
		}));
	});
}
const round$3 = (value) => Math.round(value * 1e3) / 1e3;
/** Reads ffmpeg's silencedetect log. A silence still open at the end runs to the end of the file. */
function parseSilences(log, padding) {
	const time = /Duration: (\d+):(\d+):([\d.]+)/.exec(log);
	const duration = time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : 0;
	const raw = [];
	let open = null;
	for (const match of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
		const value = Math.max(0, Number(match[2]));
		if (match[1] === "start") open = value;
		else if (open !== null) {
			raw.push([open, value]);
			open = null;
		}
	}
	if (open !== null && duration > open) raw.push([open, duration]);
	const silences = raw.map(([start, end]) => [start <= 0 ? 0 : start + padding, end >= duration ? duration : end - padding]).filter(([start, end]) => end - start > .01).map(([start, end]) => [round$3(start), round$3(end)]);
	const speech = [];
	let at = 0;
	for (const [start, end] of silences) {
		if (start > at) speech.push([round$3(at), round$3(start)]);
		at = end;
	}
	if (duration > at) speech.push([round$3(at), round$3(duration)]);
	const silent = silences.reduce((sum, [start, end]) => sum + end - start, 0);
	return {
		duration: round$3(duration),
		silences,
		speech,
		silent_seconds: round$3(silent)
	};
}
const SPEECH_BAND = "highpass=f=300,highpass=f=300,lowpass=f=3400,";
async function findSilences(ffmpeg, file, { minSilence = .5, thresholdDb = -35, padding = .1, speechBand = false } = {}) {
	const { code, stderr } = await run(ffmpeg, [
		"-hide_banner",
		"-nostats",
		"-i",
		file,
		"-vn",
		"-af",
		`${speechBand ? SPEECH_BAND : ""}silencedetect=noise=${thresholdDb}dB:d=${minSilence}`,
		"-f",
		"null",
		"-"
	]);
	if (code !== 0 && !/silence|Duration/.test(stderr)) throw new Error(`ffmpeg couldn't read ${file}: ${stderr.trim().split("\n").at(-1) ?? ""}`);
	if (!/Audio:/.test(stderr)) throw new Error(`${file} has no audio.`);
	return {
		file,
		...parseSilences(stderr, padding)
	};
}
/** Each channel's peak level in dB over the first `seconds` of a file's first sound, -Infinity for digital silence. */
async function channelPeaks(ffmpeg, file, seconds = 120) {
	const { stderr } = await run(ffmpeg, [
		"-hide_banner",
		"-nostats",
		"-t",
		String(seconds),
		"-i",
		file,
		"-map",
		"0:a:0",
		"-af",
		"astats=measure_overall=none:measure_perchannel=Peak_level",
		"-f",
		"null",
		"-"
	], 6e4);
	return [...stderr.matchAll(/Peak level dB: (\S+)/g)].map((match) => match[1] === "-inf" ? -Infinity : Number(match[1]));
}
/** The one channel with sound when the others are silent, as a mic plugged into one side records it; null otherwise. */
function soundChannel(peaks) {
	const heard = peaks.flatMap((peak, index) => peak > -60 ? [index + 1] : []);
	return peaks.length > 1 && heard.length === 1 ? heard[0] : null;
}
/** A frame of a media file as a JPEG at most 640 pixels wide. */
async function mediaFrame(ffmpeg, file, seconds, out) {
	const { code } = await run(ffmpeg, [
		"-hide_banner",
		"-loglevel",
		"error",
		"-y",
		"-ss",
		String(Math.max(0, seconds)),
		"-i",
		file,
		"-frames:v",
		"1",
		"-vf",
		"scale='min(640,iw)':-1",
		"-q:v",
		"4",
		out
	], 6e4);
	return code === 0 && fs.existsSync(out);
}
/** A still Resolve exported, made small: a JPEG at most `width` pixels wide. Keeps the original when ffmpeg can't, and
* keeps Resolve's own JPEGs, which ExportFrame already sized. */
async function shrinkImage(ffmpeg, file, width = 640) {
	if (!ffmpeg || file.endsWith(".jpg")) return file;
	const out = file.replace(/\.[^.]+$/, ".jpg");
	const { code } = await run(ffmpeg, [
		"-hide_banner",
		"-loglevel",
		"error",
		"-y",
		"-i",
		file,
		"-vf",
		`scale='min(${width},iw)':-1`,
		"-q:v",
		"4",
		out
	], 6e4);
	if (code !== 0 || !fs.existsSync(out)) return file;
	fs.rmSync(file, { force: true });
	return out;
}
/** A fresh folder for frames, under one that drops folders older than an hour. */
function framesDir(root) {
	fs.mkdirSync(root, { recursive: true });
	for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
		const full = path.join(root, entry.name);
		if (entry.isDirectory() && Date.now() - fs.statSync(full).mtimeMs > 36e5) fs.rmSync(full, {
			recursive: true,
			force: true
		});
	}
	return fs.mkdtempSync(path.join(root, "frames-"));
}
// src/reframe.ts
const MIDDLE = {
	x: .5,
	y: .5
};
const SHAPES = {
	vertical: {
		width: 1080,
		height: 1920
	},
	square: {
		width: 1080,
		height: 1080
	}
};
/** What Resolve does with a picture of another size than the timeline's (its timelineInputResMismatchBehavior), per axis. */
const SIZING = {
	scaleToCrop: (x, y) => [Math.max(x, y), Math.max(x, y)],
	scaleToFit: (x, y) => [Math.min(x, y), Math.min(x, y)],
	centerCrop: () => [1, 1],
	stretch: (x, y) => [x, y]
};
/** Resolve's setting as the timeline reports it; Resolve's own default when it reports none. */
function inputSizing(value) {
	return typeof value === "string" && Object.hasOwn(SIZING, value) ? value : "scaleToFit";
}
/** A clip's Resolution as Resolve gives it ("1920x1080"); null for clips without a picture size, such as titles. */
function parseResolution(value) {
	const match = typeof value === "string" ? /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(value) : null;
	const width = Number(match?.[1]);
	const height = Number(match?.[2]);
	return width > 0 && height > 0 ? {
		width,
		height
	} : null;
}
/** Above 1 the picture is enlarged, and soft. */
function enlargement(source, frame) {
	return Math.max(frame.width / source.width, frame.height / source.height);
}
const round$2 = (value, places) => Math.round(value * 10 ** places) / 10 ** places || 0;
function frameClip(source, frame, sizing, subject = MIDDLE) {
	const fill = enlargement(source, frame);
	const [x, y] = SIZING[sizing](frame.width / source.width, frame.height / source.height);
	const width = source.width * fill;
	const height = source.height * fill;
	const clamp = (value, room) => Math.min(room, Math.max(-room, value));
	return {
		ZoomX: round$2(fill / x, 4),
		ZoomY: round$2(fill / y, 4),
		Pan: round$2(clamp((.5 - subject.x) * width, (width - frame.width) / 2), 2),
		Tilt: round$2(clamp((subject.y - .5) * height, (height - frame.height) / 2), 2)
	};
}
// src/render.ts
const errorText = (error) => error instanceof Error ? error.message : String(error);
/** The rendered file: Resolve names it in the job, adding the extension; look for it when it doesn't. */
function outputFile(started) {
	const named = path.join(started.target_dir, started.file_name);
	if (fs.existsSync(named) && fs.statSync(named).isFile()) return named;
	const stem = path.parse(started.file_name).name;
	if (!fs.existsSync(started.target_dir)) return null;
	const match = fs.readdirSync(started.target_dir).find((file) => path.parse(file).name === stem);
	return match ? path.join(started.target_dir, match) : null;
}
/** Renders one timeline. Events end with "done" or "error"; finished resolves with that last event. */
function renderTimeline(connection, request, onEvent = () => {}, pollMs = 500) {
	let stopping = false;
	return {
		stop() {
			stopping = true;
		},
		finished: (async () => {
			let started;
			try {
				fs.mkdirSync(request.dir, { recursive: true });
				started = await connection.runScript("render_start", {
					dir: request.dir,
					name: request.name,
					timeline_id: request.timelineId,
					preset: request.preset,
					format: request.format,
					codec: request.codec,
					width: request.width,
					height: request.height,
					max_width: request.maxWidth,
					from_frame: request.fromFrame,
					to_frame: request.toFrame,
					audio: request.audio,
					video: request.video
				}, 30);
			} catch (error) {
				return {
					event: "error",
					message: errorText(error)
				};
			}
			onEvent({
				event: "start",
				timeline: started.timeline
			});
			let result;
			try {
				let last = -1;
				let status = null;
				for (;;) {
					if (stopping) {
						await connection.runScript("render_stop", {}, 45);
						break;
					}
					const poll = await connection.runScript("render_poll", { job: started.restore.job }, 10);
					status = poll.status;
					if (!poll.rendering) break;
					if (poll.percent !== last) onEvent({
						event: "progress",
						percent: last = poll.percent
					});
					await new Promise((resolve) => setTimeout(resolve, pollMs));
				}
				const file = outputFile(started);
				if (stopping) {
					if (file) fs.rmSync(file, { force: true });
					result = {
						event: "error",
						message: "Render stopped.",
						stopped: true
					};
				} else if (status !== "Complete" || !file) result = {
					event: "error",
					message: `Resolve's render ended with status ${status ?? "unknown"}.`
				};
				else result = {
					event: "done",
					file,
					timeline: started.timeline
				};
			} catch (error) {
				result = {
					event: "error",
					message: errorText(error)
				};
			}
			try {
				await connection.runScript("render_finish", { restore: started.restore }, 30);
				const page = started.restore.page;
				for (let attempt = 0; typeof page === "string" && attempt < 10; attempt += 1) {
					if ((await connection.runScript("render_page", { page }, 10)).page === page && attempt > 0) break;
					await new Promise((resolve) => setTimeout(resolve, pollMs));
				}
			} catch (error) {
				console.error(`Couldn't put Resolve back after rendering: ${errorText(error)}`);
			}
			return result;
		})().then((event) => {
			onEvent(event);
			return event;
		})
	};
}
// src/graph.ts
const EASES = [
	"linear",
	"ease_in",
	"ease_out",
	"ease_in_out",
	"overshoot"
];
/** The clip's picture, for a graph that is a clip's effect: its comp's MediaIn1. */
const PICTURE = "MediaIn1";
const TAKEN = /* @__PURE__ */ new Set([
	PICTURE,
	"MediaOut1",
	"Template"
]);
const ROUTER = "ClipIn";
const OUTPUTS = {
	...Object.fromEntries([
		"RectangleMask",
		"EllipseMask",
		"PolylineMask",
		"TriangleMask",
		"BitmapMask",
		"MultiPoly"
	].map((type) => [type, "Mask"])),
	...Object.fromEntries([
		"BezierSpline",
		"XYPath",
		"PublishText",
		"PublishNumber",
		"PublishPoint",
		"PublishFuID",
		"PerturbNumber",
		"PerturbPoint",
		"PerturbPolyLine",
		"LUTBezier",
		"LUTLookup"
	].map((type) => [type, "Value"])),
	...Object.fromEntries([
		"MtlBlinn",
		"MtlPhong",
		"MtlWard",
		"MtlReflect",
		"MtlCookTorrance",
		"MtlChanBool",
		"MtlMerge3D",
		"BumpMap",
		"SphereMap",
		"Texture2DOperator",
		"TextureTransformOperator",
		"FalloffOperator"
	].map((type) => [type, "MaterialOutput"])),
	StyledTextFollower: "StyledText",
	TextScramble: "ScrambledText",
	KeyStretcher: "Result",
	KeyStretcherMod: "Result",
	Calculation: "Result",
	PolyPath: "Position",
	Vector: "Position",
	Shake: "Position",
	Duplicate3D: "Data3D",
	Replicate3D: "Data3D"
};
const MODIFIERS = /* @__PURE__ */ new Set([
	...Object.keys(OUTPUTS).filter((type) => OUTPUTS[type] === "Value"),
	"StyledTextFollower",
	"TextScramble",
	"KeyStretcherMod",
	"Calculation",
	"PolyPath",
	"Vector",
	"Shake"
]);
const GENERATORS = /* @__PURE__ */ new Set([
	"Background",
	"TextPlus",
	"FastNoise",
	"Plasma",
	"DaySky",
	"sRender",
	"pRender",
	"Renderer3D"
]);
const GENERATOR_DEFAULTS = {
	UseFrameFormatSettings: 1,
	GlobalOut: 2e4
};
const STYLED_TEXT = { StyledTextFollower: "Text" };
const outputOf = (type) => OUTPUTS[type] ?? "Output";
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const REGID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/;
const LUA_KEYWORDS = new Set("and break do else elseif end false for function if in local nil not or repeat return then true until while".split(" "));
const LUA_GLOBALS = new Set("assert collectgarbage coroutine debug dofile error gcinfo getfenv getmetatable io ipairs jit load loadfile loadstring math module newproxy next os package pairs pcall print rawequal rawget rawset require select setfenv setmetatable string table tonumber tostring type unpack xpcall bit ffi bmd fu fusion app comp composition self eyeon".split(" "));
const isRegId = (type) => typeof type === "string" && REGID.test(type) && !LUA_GLOBALS.has(type.split(".")[0]) && !type.split(".").some((part) => LUA_KEYWORDS.has(part));
const INPUT_ID = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const MAX_TOOLS = 200;
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isPoint = (value) => Array.isArray(value) && value.length === 2 && value.every(isNumber);
const isEase = (value) => EASES.includes(value);
const CALLABLE = new Set("Point Text iif abs acos asin atan atan2 ceil cos deg exp floor fmod frexp ldexp log log10 max min mod modf pow rad random sin sqrt tan".split(" "));
/** Why an expression can't be one, or null when it can. */
function expressionProblem(expression) {
	if (!expression.trim() || expression.length > 2e3) return "is an expression up to 2000 characters";
	const words = (expression.match(/"[^"\\\n]*"|'[^'\\\n]*'|[A-Za-z_][A-Za-z0-9_]*|\d+(\.\d*)?([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?|\.\.|[=~<>]=|\s+|./g) ?? []).filter((token) => !/^\s+$/.test(token));
	for (const [i, token] of words.entries()) {
		const before = words[i - 1];
		const word = (text) => !!text && /^[A-Za-z_]/.test(text);
		if (/^[[\]{}:;#\\`$@]$/.test(token) || token === "=") return `can't use ${token}: an expression reads inputs and calls Fusion's math functions`;
		if (token === "function" || token === "end") return "can't define a function";
		if (token === "(" && word(before) && (!CALLABLE.has(before) || words[i - 2] === ".")) return `can't call ${before}: only ${[...CALLABLE].join(", ")}`;
		if (token === "(" && before === ")") return "can't call what a call returns";
		if (token === "\"" || token === "'") return "has a string that isn't closed, or has a backslash in it";
		if (/^["']/.test(token) && (word(before) || before === ")")) return "can't call anything with a string";
	}
	return null;
}
var Problems = class {
	list = [];
	/** Notes a problem; undefined, for the value that isn't one. */
	add(path, problem) {
		this.list.push(`${path} ${problem}`);
	}
};
function parseKeys(raw, path, problems) {
	const { keys, ease, ...rest } = raw;
	if (Object.keys(rest).length) return problems.add(path, `has keys and ${Object.keys(rest).join(", ")}: keyframes are {"keys": [[frame, value], …], "ease": …}`);
	if (ease !== void 0 && !isEase(ease)) return problems.add(`${path}.ease`, `is one of ${EASES.join(", ")}`);
	if (!Array.isArray(keys) || keys.length === 0) return problems.add(`${path}.keys`, "is a list of [frame, value] or [frame, value, ease]");
	const points = isPoint(keys[0]?.[1]);
	let last = -1;
	for (const [i, key] of keys.entries()) {
		if (!(Array.isArray(key) && (key.length === 2 || key.length === 3 && isEase(key[2])) && Number.isInteger(key[0]) && key[0] > last && (points ? isPoint(key[1]) : isNumber(key[1])))) return problems.add(`${path}.keys[${i}]`, `is [frame, ${points ? "[x, y]" : "number"}] or [frame, value, ease]: whole frames from 0, each after the one before, every value ${points ? "a point" : "a number"}`);
		last = key[0];
	}
	return {
		keys,
		...ease ? { ease } : {}
	};
}
function parseValue(raw, path, tools, problems) {
	if (isNumber(raw)) return raw;
	if (typeof raw === "string") return raw.length <= 1e4 ? raw : problems.add(path, "is text up to 10000 characters");
	if (isPoint(raw)) return [raw[0], raw[1]];
	if (!isObject(raw)) return problems.add(path, "is a number, text, a point [x, y], or an object: from, fuid, keys, expression, gradient or polyline");
	const kinds = [
		"from",
		"fuid",
		"keys",
		"expression",
		"gradient",
		"polyline"
	].filter((key) => key in raw);
	if (kinds.length !== 1) return problems.add(path, `has one of from, fuid, keys, expression, gradient or polyline${kinds.length ? `, not ${kinds.join(" and ")}` : ""}`);
	const extra = (allowed) => Object.keys(raw).filter((key) => !allowed.includes(key));
	switch (kinds[0]) {
		case "from": {
			const { from, output } = raw;
			if (extra(["from", "output"]).length) return problems.add(path, `has from and ${extra(["from", "output"]).join(", ")}`);
			if (typeof from !== "string" || !(Object.hasOwn(tools, from) || from === "MediaIn1")) return problems.add(`${path}.from`, `is a tool in this graph, or ${PICTURE} for the clip's picture; there is no tool "${String(from)}"`);
			if (output !== void 0 && !(typeof output === "string" && INPUT_ID.test(output))) return problems.add(`${path}.output`, "is an output id such as Output, Mask or Value");
			return {
				from,
				...output !== void 0 ? { output } : {}
			};
		}
		case "fuid": return typeof raw.fuid === "string" && raw.fuid.trim() && raw.fuid.length <= 200 && extra(["fuid"]).length === 0 ? { fuid: raw.fuid } : problems.add(path, "is {\"fuid\": \"Screen\"}: one of the choices the input has");
		case "keys": return parseKeys(raw, path, problems);
		case "expression": {
			const { expression, value } = raw;
			if (extra(["expression", "value"]).length) return problems.add(path, `has expression and ${extra(["expression", "value"]).join(", ")}`);
			const problem = typeof expression === "string" ? expressionProblem(expression) : "is text";
			if (problem) return problems.add(`${path}.expression`, problem);
			if (value !== void 0 && !isNumber(value) && !isPoint(value)) return problems.add(`${path}.value`, "is a number or a point: what it starts as");
			return {
				expression,
				...value !== void 0 ? { value } : {}
			};
		}
		case "gradient": {
			const stops = raw.gradient;
			return extra(["gradient"]).length === 0 && Array.isArray(stops) && stops.length >= 2 && stops.every((stop) => Array.isArray(stop) && stop.length === 2 && isNumber(stop[0]) && stop[0] >= 0 && stop[0] <= 1 && Array.isArray(stop[1]) && stop[1].length === 4 && stop[1].every(isNumber)) ? { gradient: stops } : problems.add(path, "is {\"gradient\": [[position 0 to 1, [red, green, blue, alpha]], …]} with two stops or more");
		}
		default: {
			const { polyline, closed } = raw;
			return extra(["polyline", "closed"]).length === 0 && Array.isArray(polyline) && polyline.length >= 2 && polyline.every(isPoint) && (closed === void 0 || typeof closed === "boolean") ? {
				polyline,
				...closed !== void 0 ? { closed } : {}
			} : problems.add(path, "is {\"polyline\": [[x, y], …], \"closed\": true} with two points or more");
		}
	}
}
const sources = (tool) => Object.values(tool.inputs).flatMap((value) => isObject(value) && "from" in value ? [value.from] : []);
/** The graph an agent passed, checked: names, types, values, references that resolve, no cycles. Throws every problem at once. */
function parseGraph(raw) {
	const problems = new Problems();
	if (!isObject(raw)) throw new Error("graph is an object: {\"tools\": {\"Name\": {\"type\": \"Background\", \"inputs\": {…}}}, \"output\": \"Name\"}.");
	const { tools: rawTools, output, controls: rawControls, ...rest } = raw;
	if (Object.keys(rest).length) problems.add("graph", `has tools, output and controls, not ${Object.keys(rest).join(", ")}`);
	const toolsIn = isObject(rawTools) ? rawTools : {};
	const names = Object.keys(toolsIn);
	if (!isObject(rawTools) || names.length === 0 || names.length > MAX_TOOLS) problems.add("tools", `is an object of 1 to ${MAX_TOOLS} tools by name`);
	const tools = {};
	for (const name of names) {
		const path = `tools.${name}`;
		if (!NAME.test(name) || LUA_KEYWORDS.has(name)) problems.add(path, "isn't a name: a letter, then letters, digits or _, up to 64");
		else if (TAKEN.has(name) || name === ROUTER) problems.add(path, `has a name the comp uses; ${[...TAKEN, ROUTER].join(", ")} are taken`);
		const tool = toolsIn[name];
		if (!isObject(tool)) {
			problems.add(path, "is {\"type\": RegID, \"inputs\": {…}}");
			continue;
		}
		const { type, inputs = {}, ...extra } = tool;
		if (Object.keys(extra).length) problems.add(path, `has type and inputs, not ${Object.keys(extra).join(", ")}`);
		if (!isRegId(type)) {
			problems.add(`${path}.type`, "is a Fusion RegID such as TextPlus, Background, Merge or Fuse.Name");
			continue;
		}
		if (!isObject(inputs)) {
			problems.add(`${path}.inputs`, "is an object of input ids and values");
			continue;
		}
		const parsed = {};
		for (const [id, value] of Object.entries(inputs)) {
			if (!INPUT_ID.test(id)) problems.add(`${path}.inputs.${id}`, "isn't an input id such as Center, TopLeftRed or Transform3DOp.Translate.X");
			const got = parseValue(value, `${path}.inputs.${id}`, toolsIn, problems);
			if (got !== void 0) parsed[id] = got;
		}
		tools[name] = {
			type,
			inputs: parsed
		};
	}
	if (typeof output !== "string" || !Object.hasOwn(tools, output)) problems.add("output", "is the name of the tool whose output is the graph's");
	const controls = [];
	if (rawControls !== void 0 && !Array.isArray(rawControls)) problems.add("controls", "is a list of {\"tool\", \"input\", \"name\"}");
	for (const [i, control] of (Array.isArray(rawControls) ? rawControls : []).entries()) {
		const path = `controls[${i}]`;
		const { tool, input, name, ...extra } = isObject(control) ? control : {};
		const inputs = Array.isArray(input) ? input : [input];
		if (!(isObject(control) && Object.keys(extra).length === 0 && typeof tool === "string" && Object.hasOwn(tools, tool) && inputs.length > 0 && inputs.every((id) => typeof id === "string" && INPUT_ID.test(id)) && typeof name === "string" && name.trim().length > 0 && name.length <= 60)) problems.add(path, "is {\"tool\": a tool in the graph, \"input\": an input id or a list of them (a color's four), \"name\": what the Inspector calls it}");
		else if (controls.some((other) => other.name.toLowerCase() === name.trim().toLowerCase())) problems.add(path, `has the name "${name}" twice`);
		else controls.push({
			tool,
			input: Array.isArray(input) ? input : input,
			name: name.trim()
		});
	}
	if (!problems.list.length) {
		const cycle = findCycle(tools);
		if (cycle) problems.add("tools", `loop: ${cycle.join(" → ")}. A tool can't read its own output, even through others`);
	}
	if (problems.list.length) throw new Error(`The graph isn't one: ${problems.list.join(". ")}.`);
	return {
		tools,
		output,
		controls
	};
}
function findCycle(tools) {
	const state = /* @__PURE__ */ new Map();
	const visit = (name, path) => {
		if (state.get(name) === "done" || !Object.hasOwn(tools, name)) return null;
		if (state.get(name) === "open") return [...path.slice(path.indexOf(name)), name];
		state.set(name, "open");
		for (const source of sources(tools[name])) {
			const found = visit(source, [...path, name]);
			if (found) return found;
		}
		state.set(name, "done");
		return null;
	};
	for (const name of Object.keys(tools)) {
		const found = visit(name, []);
		if (found) return found;
	}
	return null;
}
/** The graph reads the clip's picture, so it is a clip's effect. */
const readsPicture = (graph) => Object.values(graph.tools).some((tool) => sources(tool).includes(PICTURE));
const keysOf = (value) => isObject(value) && "keys" in value ? value.keys : null;
/** The frames the graph has keyframes at, from its first. */
const keyFrames = (graph) => [...new Set(Object.values(graph.tools).flatMap((tool) => Object.values(tool.inputs).flatMap((value) => (keysOf(value) ?? []).map((key) => key[0]))))].sort((a, b) => a - b);
/** Throws when a keyframe is past the clip's last frame. */
function checkKeys(graph, frames) {
	const late = Object.entries(graph.tools).flatMap(([name, tool]) => Object.entries(tool.inputs).flatMap(([id, value]) => (keysOf(value) ?? []).filter((key) => key[0] > frames).map((key) => `${name}.${id} at ${key[0]}`)));
	if (late.length) throw new Error(`Keyframes past the clip's end, frame ${frames}: ${late.join(", ")}. Frames count from the clip's first, 0.`);
}
/** The graph with its published controls set to these values, by the controls' names; a row of inputs takes a list. */
function withValues(graph, values) {
	if (values === void 0) return graph;
	const names = graph.controls.map((control) => control.name).join(", ") || "none";
	if (!isObject(values)) throw new Error(`values is an object of control names and values. Its controls: ${names}.`);
	const problems = new Problems();
	const tools = structuredClone(graph.tools);
	for (const [name, raw] of Object.entries(values)) {
		const control = graph.controls.find((each) => each.name.toLowerCase() === name.toLowerCase());
		if (!control) {
			problems.add(`values.${name}`, `isn't a control; they are ${names}`);
			continue;
		}
		const inputs = Array.isArray(control.input) ? control.input : [control.input];
		const given = inputs.length === 1 ? [raw] : raw;
		if (!Array.isArray(given) || given.length !== inputs.length) {
			problems.add(`values.${name}`, `is a list of ${inputs.length} values, for ${inputs.join(", ")}`);
			continue;
		}
		inputs.forEach((id, i) => {
			const value = parseValue(given[i], `values.${name}`, tools, problems);
			if (value !== void 0) tools[control.tool].inputs[id] = value;
		});
	}
	const cycle = findCycle(tools);
	if (cycle) problems.add("values", `make a loop: ${cycle.join(" → ")}`);
	if (problems.list.length) throw new Error(`${problems.list.join(". ")}.`);
	return {
		...graph,
		tools
	};
}
/** A Lua string: Fusion reads .setting files as Lua 5.1, which has no \u escapes. */
const luaString = (text) => `"${text.replace(/[\\"]/g, (c) => `\\${c}`).replace(/\n/g, "\\n").replace(/[\x00-\x1f\x7f]/g, (c) => `\\${String(c.charCodeAt(0)).padStart(3, "0")}`)}"`;
const luaKey = (id) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(id) && !LUA_KEYWORDS.has(id) ? id : `[${luaString(id)}]`;
const luaPoint = ([x, y]) => `{ ${x}, ${y} }`;
const CURVES = {
	linear: [
		1 / 3,
		1 / 3,
		2 / 3,
		2 / 3
	],
	ease_in: [
		1 / 3,
		0,
		2 / 3,
		1 / 3
	],
	ease_out: [
		1 / 3,
		2 / 3,
		2 / 3,
		1
	],
	ease_in_out: [
		1 / 3,
		0,
		2 / 3,
		1
	],
	overshoot: [
		.34,
		1.56,
		.64,
		1
	]
};
const round$1 = (value, places = 5) => Number(value.toFixed(places));
/** Each key's Bézier handles, as [frame, value]: each segment at the pace of the key it leaves. */
function handlesOf(keys, ease = "linear") {
	const handles = keys.map(() => ({}));
	keys.forEach(([frame, value, pace], i) => {
		const after = keys[i + 1];
		if (!after) return;
		const [x1, y1, x2, y2] = CURVES[pace ?? ease];
		const time = after[0] - frame;
		const change = after[1] - value;
		handles[i].rh = [round$1(frame + x1 * time, 3), round$1(value + y1 * change)];
		handles[i + 1].lh = [round$1(frame + x2 * time, 3), round$1(value + y2 * change)];
	});
	return handles;
}
/** A BezierSpline through the keys, each segment at the pace of the key it leaves. */
function spline(name, keys, ease = "linear") {
	const handles = handlesOf(keys, ease);
	const handle = (label, at) => at ? `, ${label} = ${luaPoint(at)}` : "";
	return [
		`\t\t\t\t${name} = BezierSpline {`,
		"					SplineColor = { Red = 240, Green = 105, Blue = 156 },",
		"					NameSet = true,",
		"					KeyFrames = {",
		...keys.map(([frame, value], i) => `\t\t\t\t\t\t[${frame}] = { ${round$1(value)}${handle("LH", handles[i].lh)}${handle("RH", handles[i].rh)} },`),
		"					},",
		"				},"
	].join("\n");
}
/**
* The graph as a macro named `name`: its tools in a GroupOperator, laid out left to right, keyframes as BezierSplines
* (an XYPath for points), a ClipIn PipeRouter on MainInput1 when it reads the clip's picture, and its controls in the
* Inspector. Throws when a name the macro needs is a tool's.
*/
function serialize(graph, name) {
	const written = [];
	const expect = {};
	const made = [name];
	const picture = readsPicture(graph);
	if (picture) made.push(ROUTER);
	const positions = layout(graph);
	const tool = (toolName, type, inputs, attributes = []) => {
		expect[toolName] = inputs.map(([id]) => id);
		const cell = toolName === ROUTER ? [0, 0] : positions.get(toolName);
		const at = cell && [110 * cell[0], 50 * cell[1]];
		written.push([
			`\t\t\t\t${toolName} = ${type} {`,
			...["NameSet = true,", ...attributes].map((line) => `\t\t\t\t\t${line}`),
			"					Inputs = {",
			...inputs.map(([id, input]) => `\t\t\t\t\t\t${luaKey(id)} = Input { ${input} },`),
			"					},",
			...at ? [`\t\t\t\t\tViewInfo = OperatorInfo { Pos = { ${at[0]}, ${at[1]} } },`] : [],
			"				},"
		].join("\n"));
	};
	const wire = (from, output) => `SourceOp = ${luaString(from)}, Source = ${luaString(output)},`;
	const keyed = (toolName, id, value) => {
		const modifier = `${toolName}${id.replace(/\W/g, "")}`;
		if (isPoint(value.keys[0][1])) {
			const keys = value.keys;
			const axis = (i) => keys.map(([frame, point, pace]) => pace ? [
				frame,
				point[i],
				pace
			] : [frame, point[i]]);
			made.push(modifier, `${modifier}X`, `${modifier}Y`);
			written.push(spline(`${modifier}X`, axis(0), value.ease), spline(`${modifier}Y`, axis(1), value.ease));
			tool(modifier, "XYPath", [["X", wire(`${modifier}X`, "Value")], ["Y", wire(`${modifier}Y`, "Value")]], PATH);
		} else {
			made.push(modifier);
			written.push(spline(modifier, value.keys, value.ease));
		}
		return wire(modifier, "Value");
	};
	const input = (toolName, type, id, value) => {
		if (typeof value === "number") return `Value = ${value},`;
		if (typeof value === "string") return STYLED_TEXT[type] === id ? `Value = StyledText { Value = ${luaString(value)} },` : `Value = ${luaString(value)},`;
		if (isPoint(value)) return `Value = ${luaPoint(value)},`;
		if ("from" in value) return value.from === "MediaIn1" ? wire(ROUTER, "Output") : wire(value.from, value.output ?? outputOf(graph.tools[value.from].type));
		if ("fuid" in value) return `Value = FuID { ${luaString(value.fuid)} },`;
		if ("keys" in value) return keyed(toolName, id, value);
		if ("expression" in value) return `${value.value === void 0 ? "" : `Value = ${isPoint(value.value) ? luaPoint(value.value) : value.value}, `}Expression = ${luaString(value.expression)},`;
		return `Value = ${shape(value)},`;
	};
	if (picture) tool(ROUTER, "PipeRouter", []);
	for (const [toolName, { type, inputs }] of Object.entries(graph.tools)) {
		const all = {
			...GENERATORS.has(type) ? GENERATOR_DEFAULTS : {},
			...inputs
		};
		tool(toolName, type, Object.entries(all).map(([id, value]) => [id, input(toolName, type, id, value)]), type === "XYPath" ? PATH : []);
	}
	for (const control of graph.controls) {
		const inputs = Array.isArray(control.input) ? control.input : [control.input];
		expect[control.tool] = [.../* @__PURE__ */ new Set([...expect[control.tool], ...inputs])];
	}
	const taken = made.filter((part, i) => Object.hasOwn(graph.tools, part) || made.indexOf(part) !== i);
	if (taken.length) throw new Error(`Rename the tools whose names make ${taken.join(", ")}: the macro names its own parts so, from a tool's name and a keyframed input's id.`);
	const published = graph.controls.flatMap((control) => {
		const inputs = Array.isArray(control.input) ? control.input : [control.input];
		return inputs.map((source, i) => ({
			op: control.tool,
			source,
			name: i === 0 ? control.name : void 0,
			grouped: inputs.length > 1,
			first: i === 0
		}));
	});
	let group = 0;
	const instances = published.map(({ op, source, name: label, grouped, first }, i) => {
		if (first) group = i + 1;
		return [
			`\t\t\t\tInput${i + 1} = InstanceInput {`,
			`\t\t\t\t\tSourceOp = ${luaString(op)},`,
			`\t\t\t\t\tSource = ${luaString(source)},`,
			...label ? [`\t\t\t\t\tName = ${luaString(label)},`] : [],
			...grouped ? [`\t\t\t\t\tControlGroup = ${group},`] : [],
			"				},"
		].join("\n");
	});
	if (picture) instances.push(`\t\t\t\tMainInput1 = InstanceInput { ${wire(ROUTER, "Input")} },`);
	return {
		setting: [
			"{",
			"	Tools = ordered() {",
			`\t\t${name} = GroupOperator {`,
			"			CtrlWZoom = false,",
			"			Inputs = ordered() {",
			...instances,
			"			},",
			"			Outputs = {",
			`\t\t\t\tMainOutput1 = InstanceOutput { ${wire(graph.output, outputOf(graph.tools[graph.output].type))} },`,
			"			},",
			"			ViewInfo = GroupInfo { Pos = { 0, 0 } },",
			"			Tools = ordered() {",
			...written,
			"			},",
			"		},",
			"	},",
			`\tActiveTool = ${luaString(name)},`,
			"}",
			""
		].join("\n"),
		macro: name,
		expect
	};
}
const PATH = ["ShowKeyPoints = false,", "DrawMode = \"ModifyOnly\","];
/** A gradient or polyline as the Lua that makes it: numbers only. */
function shape(value) {
	if ("gradient" in value) return `Gradient { Colors = { ${value.gradient.map(([at, color]) => `[${at}] = { ${color.join(", ")} }`).join(", ")} } }`;
	const points = value.polyline.map(([x, y]) => `{ X = ${x}, Y = ${y} }`).join(", ");
	return `Polyline { ${value.closed ? "Closed = true, " : ""}Points = { ${points} } }`;
}
/** The graph as steps for place_fusion.py: the macro's tools, values, wires, keyframes and expressions, without the macro. */
function build(graph) {
	const positions = layout(graph);
	const keys = (list, ease) => {
		const handles = handlesOf(list, ease);
		return list.map(([frame, value], i) => [
			frame,
			round$1(value),
			handles[i].lh ?? null,
			handles[i].rh ?? null
		]);
	};
	const step = (id, value) => {
		if (typeof value === "number" || typeof value === "string" || isPoint(value)) return {
			input: id,
			value
		};
		if ("from" in value) return value.from === "MediaIn1" ? {
			input: id,
			from: ROUTER,
			output: "Output"
		} : {
			input: id,
			from: value.from,
			output: value.output ?? outputOf(graph.tools[value.from].type)
		};
		if ("fuid" in value) return {
			input: id,
			value: value.fuid
		};
		if ("keys" in value) {
			if (!isPoint(value.keys[0][1])) return {
				input: id,
				keys: keys(value.keys, value.ease)
			};
			const points = value.keys;
			const axis = (i) => points.map(([frame, point, pace]) => pace ? [
				frame,
				point[i],
				pace
			] : [frame, point[i]]);
			return {
				input: id,
				path: [keys(axis(0), value.ease), keys(axis(1), value.ease)]
			};
		}
		if ("expression" in value) return {
			input: id,
			expression: value.expression,
			...value.value !== void 0 ? { value: value.value } : {}
		};
		return {
			input: id,
			lua: shape(value)
		};
	};
	const tools = {};
	const expect = {};
	for (const [name, { type, inputs }] of Object.entries(graph.tools)) {
		const all = Object.entries({
			...GENERATORS.has(type) ? GENERATOR_DEFAULTS : {},
			...inputs
		});
		tools[name] = {
			type,
			at: positions.get(name) ?? null,
			steps: all.map(([id, value]) => step(id, value))
		};
		expect[name] = all.map(([id]) => id);
	}
	for (const control of graph.controls) expect[control.tool] = [.../* @__PURE__ */ new Set([...expect[control.tool], ...[control.input].flat()])];
	return {
		tools,
		output: {
			tool: graph.output,
			output: outputOf(graph.tools[graph.output].type)
		},
		router: readsPicture(graph) ? ROUTER : null,
		expect
	};
}
/** Where each node goes in the Fusion page's node view, in grid cells: a column per step from the first tools, a row per tool in it. */
function layout(graph) {
	const nodes = Object.keys(graph.tools).filter((name) => !MODIFIERS.has(graph.tools[name].type));
	const column = /* @__PURE__ */ new Map();
	const depth = (name) => {
		if (column.has(name)) return column.get(name);
		const inputs = sources(graph.tools[name]).filter((source) => nodes.includes(source));
		const value = inputs.length ? 1 + Math.max(...inputs.map(depth)) : 0;
		column.set(name, value);
		return value;
	};
	const rows = /* @__PURE__ */ new Map();
	const positions = /* @__PURE__ */ new Map();
	for (const name of nodes) {
		const x = depth(name);
		const y = rows.get(x) ?? 0;
		rows.set(x, y + 1);
		positions.set(name, [x + 1, y]);
	}
	return positions;
}
// src/designs.ts
/** The tool that places each kind of design. */
const PLACED_BY = {
	title: "add_animated_title",
	caption: "add_captions",
	graph: "add_fusion"
};
const NONE = {
	fade: false,
	slide: null,
	scale: 1,
	write_on: false,
	seconds: 0,
	frames: null,
	easing: "linear",
	stagger: 0
};
/** Named motions to start from, for the way in and the way out. */
const MOTIONS = {
	slide: {
		enter: {
			...NONE,
			slide: {
				from: "below",
				edge: true
			},
			seconds: .5,
			easing: "ease_out",
			stagger: .1
		},
		exit: {
			...NONE,
			slide: {
				from: "below",
				edge: true
			},
			seconds: .35,
			easing: "ease_in",
			stagger: .05
		}
	},
	fade: {
		enter: {
			...NONE,
			fade: true,
			seconds: .4
		},
		exit: {
			...NONE,
			fade: true,
			seconds: .4
		}
	},
	typewriter: {
		enter: {
			...NONE,
			write_on: true,
			seconds: .6,
			stagger: .6
		},
		exit: {
			...NONE,
			fade: true,
			seconds: .3
		}
	},
	pop: {
		enter: {
			...NONE,
			fade: true,
			scale: .8,
			seconds: .2,
			easing: "overshoot"
		},
		exit: NONE
	},
	none: {
		enter: NONE,
		exit: NONE
	}
};
const MOTION_NAMES = Object.keys(MOTIONS);
/** The motions captions take: not typewriter. */
const CAPTION_MOTION_NAMES = MOTION_NAMES.filter((name) => !MOTIONS[name].enter.write_on && !MOTIONS[name].exit.write_on);
const captionMotion = ({ write_on: _, stagger: __, ...motion }) => motion;
const color = (hex) => hex;
const STOCK = {
	lower_third: {
		kind: "title",
		name: "lower_third",
		font: "Open Sans",
		bold: true,
		size: .06,
		uppercase: false,
		color: color("#FFFFFF"),
		outline: .03,
		outline_color: color("#000000"),
		shadow: true,
		box: null,
		position: .85,
		align: "left",
		accent: color("#FFD400"),
		subtitle_font: "Open Sans",
		subtitle_size: .038,
		subtitle_color: color("#FFFFFF"),
		...MOTIONS.slide
	},
	title: {
		kind: "title",
		name: "title",
		font: "Open Sans",
		bold: true,
		size: .09,
		uppercase: true,
		color: color("#FFFFFF"),
		outline: .04,
		outline_color: color("#000000"),
		shadow: true,
		box: null,
		position: .5,
		align: "center",
		accent: null,
		subtitle_font: "Open Sans",
		subtitle_size: .04,
		subtitle_color: color("#FFFFFF"),
		...MOTIONS.slide
	},
	clean: {
		kind: "caption",
		name: "clean",
		font: "Open Sans",
		bold: true,
		size: .065,
		uppercase: false,
		color: color("#FFFFFF"),
		outline: .06,
		outline_color: color("#000000"),
		shadow: true,
		box: null,
		position: 1,
		words: 10,
		lines: 2,
		highlight: null,
		reveal: false,
		enter: captionMotion(MOTIONS.none.enter),
		exit: captionMotion(MOTIONS.none.exit)
	},
	highlight: {
		kind: "caption",
		name: "highlight",
		font: "Open Sans",
		bold: true,
		size: .09,
		uppercase: true,
		color: color("#FFFFFF"),
		outline: .09,
		outline_color: color("#000000"),
		shadow: true,
		box: null,
		position: .85,
		words: 4,
		lines: 1,
		highlight: color("#FFD400"),
		reveal: false,
		enter: captionMotion(MOTIONS.none.enter),
		exit: captionMotion(MOTIONS.none.exit)
	},
	pop: {
		kind: "caption",
		name: "pop",
		font: "Open Sans",
		bold: true,
		size: .11,
		uppercase: true,
		color: color("#FFFFFF"),
		outline: .1,
		outline_color: color("#000000"),
		shadow: true,
		box: null,
		position: .65,
		words: 3,
		lines: 1,
		highlight: color("#39FF6A"),
		reveal: false,
		enter: captionMotion(MOTIONS.pop.enter),
		exit: captionMotion(MOTIONS.pop.exit)
	},
	boxed: {
		kind: "caption",
		name: "boxed",
		font: "Open Sans",
		bold: true,
		size: .065,
		uppercase: false,
		color: color("#FFFFFF"),
		outline: .25,
		outline_color: color("#000000"),
		shadow: false,
		box: color("#000000B3"),
		position: 1,
		words: 7,
		lines: 2,
		highlight: null,
		reveal: false,
		enter: captionMotion(MOTIONS.none.enter),
		exit: captionMotion(MOTIONS.none.exit)
	}
};
const STOCK_NAMES = Object.keys(STOCK);
const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;
var Problem = class {
	error;
	constructor(error) {
		this.error = error;
	}
};
const number = (min, max, description) => ({
	schema: {
		type: "number",
		description: `${description} ${min} to ${max}.`
	},
	parse: (value) => typeof value === "number" && value >= min && value <= max ? value : new Problem(`is a number from ${min} to ${max}`)
});
const count = (max, description) => ({
	schema: {
		type: "integer",
		description: `${description} 1 to ${max}.`
	},
	parse: (value) => Number.isInteger(value) && value >= 1 && value <= max ? value : new Problem(`is a whole number from 1 to ${max}`)
});
const flag = (description) => ({
	schema: {
		type: "boolean",
		description
	},
	parse: (value) => typeof value === "boolean" ? value : new Problem("is true or false")
});
const oneOf = (values, description) => ({
	schema: {
		type: "string",
		enum: values,
		description
	},
	parse: (value) => values.includes(value) ? value : new Problem(`is one of ${values.join(", ")}`)
});
const hex = (description) => ({
	schema: {
		type: "string",
		description: `${description} "#RRGGBB", or "#RRGGBBAA" with an opacity.`
	},
	parse: (value) => typeof value === "string" && HEX.test(value) ? color(value.toUpperCase()) : new Problem("is a color like \"#FFD400\"")
});
const hexOrNone = (description) => ({
	schema: {
		type: "string",
		description: `${description} "#RRGGBB" or "#RRGGBBAA", or "none".`
	},
	parse: (value) => value === null || value === "none" ? null : hex("").parse(value)
});
const font = (description) => ({
	schema: {
		type: "string",
		description: `${description} It must be installed on this computer; Resolve brings Open Sans.`
	},
	parse: (value) => typeof value === "string" && value.trim() && value.length <= 100 ? value.trim() : new Problem("is a font family's name")
});
const DIRECTIONS = [
	"below",
	"above",
	"left",
	"right"
];
const EASINGS = [
	"linear",
	"ease_in",
	"ease_out",
	"ease_in_out",
	"overshoot"
];
const CAPTION_MOTION_FIELDS = {
	fade: flag("Fades."),
	slide: {
		schema: {
			type: "object",
			description: "Moves in from a direction, or out to it: by distance, or from behind the edge of its own place, hidden until it moves: {\"from\": \"below\", \"edge\": true}. {\"from\": \"none\"} for no slide.",
			properties: {
				from: {
					type: "string",
					enum: [...DIRECTIONS, "none"]
				},
				distance: {
					type: "number",
					description: "A share of the frame's shorter side, 0.01 to 1."
				},
				edge: { type: "boolean" }
			},
			additionalProperties: false
		},
		parse: (value) => {
			const { from, distance, edge, ...rest } = value && typeof value === "object" ? value : {};
			if (value === null || from === "none" && distance === void 0 && edge === void 0 && Object.keys(rest).length === 0) return null;
			const direction = DIRECTIONS.includes(from) && Object.keys(rest).length === 0 ? from : null;
			if (direction && edge === true && distance === void 0) return {
				from: direction,
				edge: true
			};
			if (direction && edge === void 0 && typeof distance === "number" && distance >= .01 && distance <= 1) return {
				from: direction,
				distance
			};
			return new Problem(`is {"from": ${DIRECTIONS.join(" | ")}, and "distance": 0.01 to 1 or "edge": true}, or {"from": "none"}`);
		}
	},
	scale: {
		schema: {
			type: "number",
			description: "Grows from this size on the way in, or shrinks to it on the way out: 0 to 3. 1, its own size, for no scaling."
		},
		parse: (value) => typeof value === "number" && value >= 0 && value <= 3 ? value : new Problem("is a size from 0 to 3")
	},
	seconds: number(0, 3, "How long each part takes, in seconds;"),
	frames: {
		schema: {
			type: "integer",
			description: "How long each part takes in frames of the timeline, instead of seconds: 0 to 180."
		},
		parse: (value) => value === null || Number.isInteger(value) && value >= 0 && value <= 180 ? value : new Problem("is a whole number from 0 to 180")
	},
	easing: oneOf(EASINGS, "The pace. overshoot goes a little past and settles back, on a slide or a scale.")
};
const TITLE_MOTION_FIELDS = {
	...CAPTION_MOTION_FIELDS,
	write_on: flag("Titles only. Types the text in letter by letter (on the way out, back out), and draws the accent."),
	stagger: number(0, 2, "Titles only. Seconds between one part and the next (accent, text, subtitle); the way out goes the other way round;")
};
/** Changes to the design's own motion, or to a named one, as a function of the design's. */
function motion(word, fields, names, named) {
	return {
		schema: {
			type: "object",
			description: `How it ${word === "enter" ? "comes in" : "goes out"}: changes to this design's, or with motion, to a named one (${MOTION_NAMES.join(", ")}; typewriter is for titles).`,
			properties: {
				motion: {
					type: "string",
					enum: MOTION_NAMES,
					description: "Start from this motion instead of the design's."
				},
				...Object.fromEntries(Object.entries(TITLE_MOTION_FIELDS).map(([key, field]) => [key, field.schema]))
			},
			additionalProperties: false
		},
		parse: (value) => {
			if (!value || typeof value !== "object" || Array.isArray(value)) return new Problem("is an object: {\"motion\": \"fade\"}, or effects such as {\"seconds\": 0.8}");
			const { motion: name, ...rest } = value;
			if (name !== void 0 && !names.includes(name)) return new Problem(`motion is one of ${names.join(", ")}`);
			const changed = changes(fields, rest, `a field of ${word}`);
			if (changed instanceof Problem) return changed;
			const seconds = "seconds" in changed && !("frames" in changed) ? { frames: null } : {};
			return (base) => ({
				...name === void 0 ? base : named(MOTIONS[name][word]),
				...changed,
				...seconds
			});
		}
	};
}
const LOOK_FIELDS = {
	font: font("Font family."),
	bold: flag("Bold."),
	size: number(.02, .25, "Font size as a share of the frame's shorter side;"),
	uppercase: flag("All capitals."),
	color: hex("Text color:"),
	outline: number(0, .5, "Outline width as a share of size, 0 for none; with a box, the box's margin around the text;"),
	outline_color: hex("Outline color:"),
	shadow: flag("A shadow under the text."),
	box: hexOrNone("A box behind each line instead of an outline:"),
	position: number(0, 1, "Where in the part of the frame that is safe for text: 0 its top, 1 its bottom;")
};
const TITLE_FIELDS = {
	...LOOK_FIELDS,
	align: oneOf(["left", "center"], "left: a lower third, its accent a bar beside it. center: a title card, its accent a line under it."),
	accent: hexOrNone("The accent's color:"),
	subtitle_font: font("The subtitle's font family."),
	subtitle_size: number(.02, .25, "The subtitle's font size as a share of the frame's shorter side;"),
	subtitle_color: hex("The subtitle's color:"),
	enter: motion("enter", TITLE_MOTION_FIELDS, MOTION_NAMES, (m) => m),
	exit: motion("exit", TITLE_MOTION_FIELDS, MOTION_NAMES, (m) => m)
};
const CAPTION_FIELDS = {
	...LOOK_FIELDS,
	words: count(20, "Most words on screen at once:"),
	lines: count(3, "Most lines on screen at once:"),
	highlight: hexOrNone("The word being said, in this color:"),
	reveal: flag("Words appear as they are said."),
	enter: motion("enter", CAPTION_MOTION_FIELDS, CAPTION_MOTION_NAMES, captionMotion),
	exit: motion("exit", CAPTION_MOTION_FIELDS, CAPTION_MOTION_NAMES, captionMotion)
};
/** Checks each field of an object of changes: their values, or every problem at once. */
function changes(fields, value, what) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return new Problem("is an object");
	const problems = [];
	const values = {};
	for (const [key, given] of Object.entries(value)) {
		const field = Object.hasOwn(fields, key) ? fields[key] : void 0;
		if (!field) {
			problems.push(`${key} isn't ${what}; they are ${Object.keys(fields).join(", ")}`);
			continue;
		}
		const parsed = field.parse(given);
		if (parsed instanceof Problem) problems.push(`${key} ${parsed.error}`);
		else values[key] = parsed;
	}
	return problems.length ? new Problem(problems.join(". ")) : values;
}
/** save_design's fields besides name and based_on: a title's and a caption's. */
const DESIGN_SCHEMA = Object.fromEntries(Object.entries({
	...TITLE_FIELDS,
	...CAPTION_FIELDS
}).map(([key, field]) => {
	const only = !Object.hasOwn(CAPTION_FIELDS, key) ? "Titles only. " : !Object.hasOwn(TITLE_FIELDS, key) ? "Captions only. " : "";
	return [key, {
		...field.schema,
		description: `${only}${String(field.schema.description)}`
	}];
}));
/** A design with changes on top, checked field by field. Throws a message for the agent when one is wrong. */
function changeDesign(base, name, given) {
	const changed = changes(base.kind === "title" ? TITLE_FIELDS : CAPTION_FIELDS, given, `a field of a ${base.kind} design`);
	if (changed instanceof Problem) throw new Error(`${changed.error}.`);
	const design = {
		...base,
		name
	};
	for (const [key, value] of Object.entries(changed)) design[key] = typeof value === "function" ? value(base[key]) : value;
	return design;
}
const DESIGNS_FOLDER = "Linker AI";
/** Resolve's folder for the user's own Edit page titles on this computer. */
function fusionTitlesDir(platform = process.platform, env = process.env, home = os.homedir()) {
	if (platform === "win32") return path.win32.join(env.APPDATA ?? path.win32.join(home, "AppData", "Roaming"), "Blackmagic Design", "DaVinci Resolve", "Support", "Fusion", "Templates", "Edit", "Titles");
	const fusion = platform === "darwin" ? [
		"Library",
		"Application Support",
		"Blackmagic Design",
		"DaVinci Resolve",
		"Fusion"
	] : [
		".local",
		"share",
		"DaVinciResolve",
		"Fusion"
	];
	return path.posix.join(home, ...fusion, "Templates", "Edit", "Titles");
}
/** A design's name: Resolve shows it in its Effects library, so it is its files' name too. */
function designName(value) {
	const name = typeof value === "string" ? value.trim() : "";
	if (!name || name.length > 60 || /[\\/:*?"<>|]/.test(name) || name.startsWith(".")) throw new Error("name is up to 60 characters, without \\ / : * ? \" < > | and not starting with a dot: Resolve shows it in its Effects library.");
	return name;
}
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
/** The designs saved in titlesDir. A file that isn't one is left out. */
function savedDesigns(titlesDir) {
	const dir = path.join(titlesDir, DESIGNS_FOLDER);
	return (fs.existsSync(dir) ? fs.readdirSync(dir).filter((file) => file.endsWith(".json")).sort() : []).flatMap((file) => {
		try {
			const { kind, name, ...fields } = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
			if (kind === "graph") return [{
				kind,
				name: designName(name),
				graph: parseGraph(fields.graph)
			}];
			const base = kind === "title" ? STOCK.lower_third : kind === "caption" ? STOCK.clean : null;
			return base ? [changeDesign(base, designName(name), fields)] : [];
		} catch {
			return [];
		}
	});
}
function findDesign(titlesDir, name, kind) {
	const all = [...Object.values(STOCK), ...savedDesigns(titlesDir)];
	const found = all.find((design) => sameName(design.name, name));
	const names = (of) => all.filter((design) => design.kind === of).map((design) => design.name).join(", ");
	const list = `Titles: ${names("title")}. Captions: ${names("caption")}.${names("graph") ? ` Graphs: ${names("graph")}.` : ""}`;
	if (!found) throw new Error(`There is no design "${name}". ${list}`);
	if (kind && found.kind !== kind) throw new Error(`"${found.name}" is a design for ${PLACED_BY[found.kind]}. ${list}`);
	return found;
}
/** Writes a design and its .setting, in place of one of the same name in any case. Returns the two files. */
function saveDesign(titlesDir, design, setting) {
	const dir = path.join(titlesDir, DESIGNS_FOLDER);
	const effects = path.join(path.dirname(titlesDir), "Effects", DESIGNS_FOLDER);
	const settingDir = design.kind === "graph" && readsPicture(design.graph) ? effects : dir;
	const keep = [path.join(dir, `${design.name}.json`), path.join(settingDir, `${design.name}.setting`)];
	fs.mkdirSync(settingDir, { recursive: true });
	fs.mkdirSync(dir, { recursive: true });
	for (const folder of [dir, effects].filter((folder) => fs.existsSync(folder))) for (const file of fs.readdirSync(folder)) {
		const base = file.replace(/\.(json|setting)$/, "");
		if (base !== file && sameName(base, design.name) && !keep.includes(path.join(folder, file))) fs.rmSync(path.join(folder, file));
	}
	const write = (file, text) => {
		fs.writeFileSync(`${file}.tmp`, text);
		fs.renameSync(`${file}.tmp`, file);
		return file;
	};
	return {
		json: write(keep[0], `${JSON.stringify(design, null, 2)}\n`),
		setting: write(keep[1], setting)
	};
}
// src/fusion.ts
/** The part of the frame text keeps to: on a phone, the bottom fifth, the top tenth and the right edge are under buttons. */
function safeArea({ width, height }) {
	return height > width ? {
		left: .14 * width,
		right: .86 * width,
		top: .1 * height,
		bottom: .8 * height
	} : {
		left: .05 * width,
		right: .95 * width,
		top: .05 * height,
		bottom: .95 * height
	};
}
const CHAR_WIDTH = {
	lower: .54,
	upper: .64
};
const MAX_LINES = {
	text: 3,
	subtitle: 2
};
/** Words on as few lines of `chars` characters as they fit; two lines break where the longer one is shortest. */
function breakLines$1(words, lines, chars) {
	const length = (part) => part.join(" ").length;
	const greedy = [];
	for (const word of words) {
		const line = greedy.at(-1);
		if (line && length([...line, word]) <= chars) line.push(word);
		else greedy.push([word]);
	}
	if (greedy.length > lines) return null;
	let best = greedy;
	if (greedy.length === 2) for (let at = 1; at < words.length; at += 1) {
		const top = words.slice(0, at);
		const bottom = words.slice(at);
		const longest = Math.max(length(top), length(bottom));
		if (longest > chars) continue;
		const bestLongest = Math.max(length(best[0]), length(best[1]));
		if (longest < bestLongest || longest === bestLongest && length(top) < length(best[0])) best = [top, bottom];
	}
	return best.map((line) => line.join(" "));
}
const PARTS = [
	"Accent",
	"Text",
	"Subtitle"
];
const round = (value, places = 5) => Number(value.toFixed(places));
/** Keyframes through points, each segment at the pace of the point it leaves. */
const curve = (points) => ({ keys: points.map(({ frame, value, next }) => next ? [
	frame,
	value,
	next
] : [frame, value]) });
/**
* A channel's keyframes: from hidden to shown on the way in, back to hidden on the way out, still in between. Null when
* neither moves it. Only a slide or a scale overshoots: a fade or a write-on past its end looks wrong.
*/
function keyframes(shown, enter, exit, overshoots) {
	if (!enter && !exit) return null;
	const pace = (easing) => easing === "overshoot" && !overshoots ? "ease_out" : easing;
	const points = [];
	if (enter) points.push({
		frame: enter.window.from,
		value: enter.hidden,
		next: pace(enter.window.easing)
	}, {
		frame: enter.window.to,
		value: shown
	});
	if (exit) {
		const last = points.at(-1);
		if (last?.frame === exit.window.from) last.next = pace(exit.window.easing);
		else points.push({
			frame: exit.window.from,
			value: shown,
			next: pace(exit.window.easing)
		});
		points.push({
			frame: exit.window.to,
			value: exit.hidden
		});
	}
	return curve(points);
}
/** A value that jumps at frames: held until the frame before each jump. Null when it never changes. */
function steps(jumps) {
	const points = [];
	for (const { frame, value } of jumps) {
		const last = points.at(-1);
		if (last && frame <= last.frame) last.value = value;
		else {
			if (last && frame - 1 > last.frame) points.push({
				frame: frame - 1,
				value: last.value
			});
			points.push({
				frame,
				value
			});
		}
	}
	return new Set(points.map((point) => point.value)).size > 1 ? curve(points) : null;
}
/** "#RRGGBBAA" as four inputs from 0 to 1, named as Text+ (Red1…) or a Background (TopLeftRed…) names them. */
function colorInputs(hex, name) {
	const at = (index) => round(Number.parseInt(hex.slice(index, index + 2), 16) / 255, 4);
	return {
		[name("Red")]: at(1),
		[name("Green")]: at(3),
		[name("Blue")]: at(5),
		[name("Alpha")]: hex.length === 9 ? at(7) : 1
	};
}
/** How far a slide moves a part, in pixels: across or down the screen. */
function offset(slide, box, short) {
	const across = slide.from === "left" || slide.from === "right";
	const distance = "edge" in slide ? across ? box.right - box.left : box.bottom - box.top : slide.distance * short;
	const sign = slide.from === "left" || slide.from === "above" ? -1 : 1;
	return across ? {
		x: sign * distance,
		y: 0
	} : {
		x: 0,
		y: sign * distance
	};
}
/** A motion set in frames takes that many of the timeline's. */
const inSeconds = (motion, fps) => motion.frames === null ? motion : {
	...motion,
	seconds: motion.frames / fps
};
const moves = (motion) => motion.seconds > 0 && (motion.fade || motion.slide !== null || motion.scale !== 1 || "write_on" in motion && motion.write_on);
const stagger = (motion) => "stagger" in motion ? motion.stagger : 0;
/** How long a motion of `count` parts takes, in seconds. */
const span = (motion, count) => moves(motion) ? (count - 1) * stagger(motion) + motion.seconds : 0;
/**
* When each of `count` parts comes in and goes out, in a clip `length` frames long: part `index` comes in after the
* ones before it, and goes out after the ones after it. The motions take at most 60% of a short clip between them.
*/
function timing(enter, exit, count, length, fps) {
	const seconds = length / fps;
	const pace = Math.min(1, .6 * seconds / Math.max(1e-9, span(enter, count) + span(exit, count)));
	const exitAt = seconds - pace * span(exit, count);
	const at = (second) => Math.min(length, Math.max(0, Math.round(second * fps)));
	return (index) => {
		const into = {
			from: at(pace * index * stagger(enter)),
			to: at(pace * (index * stagger(enter) + enter.seconds)),
			easing: enter.easing
		};
		const back = count - 1 - index;
		const outFrom = Math.max(into.to, at(exitAt + pace * back * stagger(exit)));
		const out = {
			from: outFrom,
			to: Math.max(outFrom, at(exitAt + pace * (back * stagger(exit) + exit.seconds))),
			easing: exit.easing
		};
		return {
			enter: moves(enter) && into.to > into.from ? into : null,
			exit: moves(exit) && out.to > out.from ? out : null
		};
	};
}
/** Fusion measures from the bottom left, positions as shares of the width and the height, sizes as shares of the width. */
const fusionUnits = (frame) => ({
	fx: (x) => round(x / frame.width),
	fy: (y) => round(1 - y / frame.height),
	fs: (size) => round(size / frame.width),
	point: (x, y) => [round(x / frame.width), round(1 - y / frame.height)]
});
/** A Text+ with a design's look: its font, outline, shadow and box. */
function textInputs(design, font, size, fill, frame, left) {
	return {
		...FORMAT,
		Font: font,
		Style: design.bold ? "Bold" : "Regular",
		Size: fusionUnits(frame).fs(size),
		HorizontalLeftCenterRight: left ? -1 : 0,
		...colorInputs(fill, (channel) => `${channel}1`),
		Enabled2: design.box || design.outline === 0 ? 0 : 1,
		Thickness2: design.outline,
		...colorInputs(design.outline_color, (channel) => `${channel}2`),
		Enabled3: design.shadow ? 1 : 0,
		Enabled4: design.box ? 1 : 0,
		Level4: 1,
		ExtendHorizontal4: design.outline,
		ExtendVertical4: design.outline,
		...colorInputs(design.box ?? "#000000", (channel) => `${channel}4`)
	};
}
/** A graph as it is built: its tools, and each part's chain over the ones before it. */
function builder(frame, enter, exit) {
	const { fx, fy, fs, point } = fusionUnits(frame);
	const short = Math.min(frame.width, frame.height);
	const tools = { Canvas: {
		type: "Background",
		inputs: {
			...FORMAT,
			TopLeftAlpha: 0
		}
	} };
	const tool = (name, type, inputs) => {
		tools[name] = {
			type,
			inputs
		};
	};
	const still = {
		from: 0,
		to: Number.POSITIVE_INFINITY
	};
	let below = "Canvas";
	/** A value, or its keyframes from hidden to shown and back. */
	const animate = (shown, hidden, windows, overshoots) => {
		const side = (motion, window) => {
			const value = window ? hidden(motion) : null;
			return window && value !== null ? {
				window,
				hidden: value
			} : null;
		};
		return keyframes(shown, side(enter, windows.enter), side(exit, windows.exit), overshoots) ?? shown;
	};
	/** A value that jumps at frames, or the one value it keeps. */
	const step = (jumps) => steps(jumps) ?? round(jumps[0]?.value ?? 0);
	/** The source's move, mask and fade over the parts before it. */
	const chain = (name, source, part, windows) => {
		if (windows.enter) still.from = Math.max(still.from, windows.enter.to);
		if (windows.exit) still.to = Math.min(still.to, windows.exit.from);
		const anchor = point(part.anchor.x, part.anchor.y);
		const slid = (motion) => motion.slide ? offset(motion.slide, part.box, short) : null;
		const moveX = animate(.5, (motion) => slid(motion)?.x ? round(.5 + slid(motion).x / frame.width) : null, windows, true);
		const moveY = animate(.5, (motion) => slid(motion)?.y ? round(.5 - slid(motion).y / frame.height) : null, windows, true);
		const size = animate(1, (motion) => motion.scale === 1 ? null : motion.scale, windows, true);
		const moved = typeof moveX !== "number" || typeof moveY !== "number";
		if (moved) tool(`${name}Path`, "XYPath", {
			X: moveX,
			Y: moveY
		});
		tool(`${name}Move`, "Transform", {
			Input: { from: source },
			Center: moved ? { from: `${name}Path` } : [.5, .5],
			Pivot: anchor,
			Size: size
		});
		const edges = [windows.enter && enter.slide, windows.exit && exit.slide].filter((slide) => !!slide && "edge" in slide);
		const across = edges.some((slide) => slide.from === "left" || slide.from === "right");
		const down = edges.some((slide) => slide.from === "below" || slide.from === "above");
		if (edges.length) {
			const { box } = part;
			tool(`${name}Clip`, "RectangleMask", {
				...MASK,
				Center: [fx((box.left + box.right) / 2), fy((box.top + box.bottom) / 2)],
				Width: across ? fs(box.right - box.left) : 4,
				Height: down ? fs(box.bottom - box.top) : 4
			});
		}
		const blend = animate(1, (motion) => motion.fade ? 0 : null, windows, false);
		tool(`${name}Merge`, "Merge", {
			Background: { from: below },
			Foreground: { from: `${name}Move` },
			PerformDepthMerge: 0,
			Blend: blend,
			...edges.length ? { EffectMask: { from: `${name}Clip` } } : {}
		});
		below = `${name}Merge`;
	};
	/** The graph, `length` frames long, with these inputs in the Inspector, and when it stands still. */
	const finish = (length, controls) => {
		const stretch = {
			from: Math.min(still.from, length),
			to: Math.max(Math.min(still.to, length), Math.min(still.from, length))
		};
		tool("Stretcher", "KeyStretcher", {
			Keyframes: { from: below },
			SourceEnd: length,
			StretchStart: stretch.from,
			StretchEnd: stretch.to
		});
		return {
			graph: {
				tools,
				output: "Stretcher",
				controls
			},
			still: stretch
		};
	};
	return {
		tool,
		animate,
		step,
		chain,
		finish,
		fs,
		point
	};
}
const COLOR = [
	"Red1",
	"Green1",
	"Blue1",
	"Alpha1"
];
/**
* A title as a macro `frames` long; by default long enough to read it twice. Throws a message for the agent when the
* text doesn't fit.
*/
function compileTitle(design, content, frame, frames) {
	design = {
		...design,
		enter: inSeconds(design.enter, frame.fps),
		exit: inSeconds(design.exit, frame.fps)
	};
	const left = design.align === "left";
	const area = safeArea(frame);
	const short = Math.min(frame.width, frame.height);
	const font = {
		text: Math.round(design.size * short),
		subtitle: Math.round(design.subtitle_size * short)
	};
	const outline = (size) => design.box ? 0 : design.outline * size;
	const step = (size) => design.box ? size + 2 * design.outline * size : size;
	const charWidth = (size) => size * (design.uppercase ? CHAR_WIDTH.upper : CHAR_WIDTH.lower);
	const bar = {
		width: Math.max(2, Math.round(.12 * font.text)),
		gap: Math.round(.4 * font.text)
	};
	const x0 = left && design.accent ? area.left + bar.width + bar.gap : area.left;
	const x = left ? x0 : (area.left + area.right) / 2;
	const lines = {
		text: [],
		subtitle: []
	};
	for (const key of ["text", "subtitle"]) {
		const words = (content[key] ?? "").split(/\s+/).filter(Boolean).map((word) => design.uppercase ? word.toUpperCase() : word);
		if (words.length === 0) continue;
		const chars = Math.max(1, Math.floor((area.right - x0 - 2 * outline(font[key])) / charWidth(font[key])));
		const broken = breakLines$1(words, MAX_LINES[key], chars);
		if (!broken) throw new Error(`The ${key} doesn't fit on ${MAX_LINES[key]} lines at this size. Shorten it, or save a design with a smaller size.`);
		lines[key] = broken;
	}
	const textHeight = lines.text.length * step(font.text);
	const gap = Math.round(.15 * font.text);
	const subtitleHeight = lines.subtitle.length * step(font.subtitle);
	const block = textHeight + (lines.subtitle.length ? gap + subtitleHeight : 0);
	const underline = {
		gap: Math.round(.35 * font.text),
		width: Math.round(1.2 * font.text),
		height: Math.max(2, Math.round(.08 * font.text))
	};
	const total = block + (!left && design.accent ? underline.gap + underline.height : 0);
	const pad = outline(font.text);
	const top = area.top + pad + design.position * Math.max(0, area.bottom - area.top - total - 2 * pad);
	const textBox = (y, rows, height, size) => {
		const width = Math.max(1, ...rows.map((row) => row.length)) * charWidth(size);
		const margin = outline(size) + .1 * size;
		return {
			left: (left ? x : x - width / 2) - margin,
			right: (left ? x + width : x + width / 2) + margin,
			top: y - height / 2 - .3 * size - outline(size),
			bottom: y + height / 2 + .3 * size + outline(size)
		};
	};
	const textY = top + textHeight / 2;
	const subtitleY = top + textHeight + gap + (lines.subtitle.length ? subtitleHeight : step(font.subtitle)) / 2;
	const accent = left ? {
		x: area.left + bar.width / 2,
		y: top + block / 2,
		width: bar.width,
		height: block
	} : {
		x,
		y: top + block + underline.gap + underline.height / 2,
		width: underline.width,
		height: underline.height
	};
	const parts = {
		Accent: {
			box: {
				left: accent.x - accent.width / 2,
				right: accent.x + accent.width / 2,
				top: accent.y - accent.height / 2,
				bottom: accent.y + accent.height / 2
			},
			anchor: accent,
			present: design.accent !== null
		},
		Text: {
			box: textBox(textY, lines.text, textHeight, font.text),
			anchor: {
				x,
				y: textY
			},
			present: true
		},
		Subtitle: {
			box: textBox(subtitleY, lines.subtitle, subtitleHeight || step(font.subtitle), font.subtitle),
			anchor: {
				x,
				y: subtitleY
			},
			present: lines.subtitle.length > 0
		}
	};
	const order = (left ? PARTS : [
		"Text",
		"Subtitle",
		"Accent"
	]).filter((name) => parts[name].present);
	const words = `${content.text} ${content.subtitle ?? ""}`.split(/\s+/).filter(Boolean).length;
	const length = frames ?? Math.round((span(design.enter, order.length) + 2 + words / 3 + span(design.exit, order.length)) * frame.fps);
	const windowsOf = timing(design.enter, design.exit, order.length, length, frame.fps);
	const windows = (name) => windowsOf(order.includes(name) ? order.indexOf(name) : order.indexOf("Text"));
	const macro = builder(frame, design.enter, design.exit);
	for (const name of PARTS) {
		const part = parts[name];
		const full = name === "Accent" ? macro.fs(left ? accent.height : accent.width) : 1;
		const shown = macro.animate(full, (motion) => motion.write_on ? 0 : null, windows(name), false);
		if (name === "Accent") {
			macro.tool("Accent", "Background", {
				...FORMAT,
				EffectMask: { from: "AccentShape" },
				...colorInputs(design.accent ?? "#FFFFFF00", (channel) => `TopLeft${channel}`)
			});
			macro.tool("AccentShape", "RectangleMask", {
				...MASK,
				Center: macro.point(accent.x, accent.y),
				Width: left ? macro.fs(accent.width) : shown,
				Height: left ? shown : macro.fs(accent.height)
			});
		} else {
			const key = name === "Text" ? "text" : "subtitle";
			const fill = name === "Text" ? design.color : design.subtitle_color;
			macro.tool(name, "TextPlus", {
				...textInputs(design, name === "Text" ? design.font : design.subtitle_font, font[key], fill, frame, left),
				StyledText: lines[key].join("\n"),
				Center: macro.point(part.anchor.x, part.anchor.y),
				End: shown
			});
		}
		macro.chain(name, name, part, windows(name));
	}
	const labels = left ? ["Name", "Role"] : ["Title", "Subtitle"];
	const { graph, still } = macro.finish(length, [...["Text", "Subtitle"].flatMap((tool, i) => [
		{
			tool,
			input: "StyledText",
			name: labels[i]
		},
		{
			tool,
			input: ["Font", "Style"],
			name: `${labels[i]} Font`
		},
		{
			tool,
			input: "Size",
			name: `${labels[i]} Size`
		},
		{
			tool,
			input: COLOR,
			name: `${labels[i]} Color`
		}
	]), {
		tool: "Accent",
		input: [
			"TopLeftRed",
			"TopLeftGreen",
			"TopLeftBlue",
			"TopLeftAlpha"
		],
		name: "Accent Color"
	}]);
	return {
		graph,
		macro: TITLE_MACRO,
		frames: length,
		still,
		lines: [...lines.text, ...lines.subtitle]
	};
}
const TITLE_MACRO = "LinkerTitle";
const CAPTION_MACRO = "LinkerCaption";
/** Where captions go: their font size and line height in pixels, and how many characters fit on a line. */
function captionLayout(design, frame) {
	const area = safeArea(frame);
	const font = Math.round(design.size * Math.min(frame.width, frame.height));
	const outline = design.box ? 0 : design.outline * font;
	const charWidth = font * (design.uppercase ? CHAR_WIDTH.upper : CHAR_WIDTH.lower);
	return {
		area,
		font,
		outline,
		charWidth,
		step: design.box ? font + 2 * design.outline * font : font,
		chars: Math.max(1, Math.floor((area.right - area.left - 2 * outline) / charWidth))
	};
}
/** How many words and lines a caption in this design holds, and how many characters fit on a line. */
function captionLimits(design, frame) {
	return {
		words: design.words,
		lines: design.lines,
		chars: captionLayout(design, frame).chars
	};
}
/**
* A caption as a macro, from its first frame on the timeline to its last: its words timed as they are said, the word
* being said in the highlight color, and each word appearing as it is said when the design reveals them. `start` is
* its first frame, counted from the timeline's first.
*/
function compileCaption(design, caption, frame) {
	design = {
		...design,
		enter: inSeconds(design.enter, frame.fps),
		exit: inSeconds(design.exit, frame.fps)
	};
	const start = Math.round(caption.start * frame.fps);
	const length = Math.max(1, Math.round(caption.end * frame.fps) - start);
	const { area, font, outline, charWidth, step } = captionLayout(design, frame);
	const rows = caption.lines.map((line) => line.map((word) => design.uppercase ? word.text.toUpperCase() : word.text));
	const text = rows.map((row) => row.join(" ")).join("\n");
	const half = rows.length * step / 2 + outline;
	const middle = area.top + half + design.position * Math.max(0, area.bottom - area.top - 2 * half);
	const x = (area.left + area.right) / 2;
	const width = Math.max(...rows.map((row) => row.join(" ").length)) * charWidth;
	const margin = outline + .1 * font;
	const part = {
		box: {
			left: x - width / 2 - margin,
			right: x + width / 2 + margin,
			top: middle - half - .3 * font,
			bottom: middle + half + .3 * font
		},
		anchor: {
			x,
			y: middle
		},
		present: true
	};
	let at = 0;
	const said = rows.flatMap((row, r) => row.map((word, w) => {
		const from = at;
		at += word.length + (w < row.length - 1 || r < rows.length - 1 ? 1 : 0);
		return {
			from: from / text.length,
			to: (from + word.length) / text.length,
			frame: Math.min(length - 1, Math.max(0, Math.round(caption.lines[r][w].start * frame.fps) - start))
		};
	}));
	const macro = builder(frame, design.enter, design.exit);
	macro.tool("CaptionText", "PublishText", { Value: text });
	const reveal = design.reveal ? macro.step(said.map((word) => ({
		frame: word.frame,
		value: word.to
	}))) : 1;
	macro.tool("Base", "TextPlus", {
		...textInputs(design, design.font, font, design.color, frame, false),
		StyledText: { from: "CaptionText" },
		Center: macro.point(x, middle),
		End: reveal
	});
	if (design.highlight) {
		macro.tool("Highlight", "TextPlus", {
			...textInputs({
				...design,
				outline: 0,
				shadow: false,
				box: null
			}, design.font, font, design.highlight, frame, false),
			Size: {
				expression: "Base.Size",
				value: macro.fs(font)
			},
			StyledText: { from: "CaptionText" },
			Center: macro.point(x, middle),
			Start: macro.step(said.map((word) => ({
				frame: word.frame,
				value: word.from
			}))),
			End: macro.step(said.map((word) => ({
				frame: word.frame,
				value: word.to
			})))
		});
		macro.tool("Words", "Merge", {
			Background: { from: "Base" },
			Foreground: { from: "Highlight" },
			PerformDepthMerge: 0
		});
	}
	macro.chain("Caption", design.highlight ? "Words" : "Base", part, timing(design.enter, design.exit, 1, length, frame.fps)(0));
	const { graph, still } = macro.finish(length, [
		{
			tool: "CaptionText",
			input: "Value",
			name: "Text"
		},
		{
			tool: "Base",
			input: "Size",
			name: "Size"
		},
		{
			tool: "Base",
			input: COLOR,
			name: "Color"
		},
		...design.highlight ? [{
			tool: "Highlight",
			input: COLOR,
			name: "Highlight Color"
		}] : []
	]);
	return {
		graph,
		macro: CAPTION_MACRO,
		frames: length,
		still,
		lines: text.split("\n"),
		start
	};
}
/** A saved design's .setting for Resolve's Effects library: sample words, at the length a title or caption of them gets. */
function librarySetting(design) {
	const frame = {
		width: 1920,
		height: 1080,
		fps: 30
	};
	if (design.kind === "caption") {
		const compiled = compileCaption(design, {
			start: 0,
			end: 2,
			lines: [[
				"Your",
				"caption",
				"here"
			].map((text, i) => ({
				text,
				start: .5 * i,
				end: .5 * i + .4
			}))]
		}, frame);
		return serialize(compiled.graph, compiled.macro).setting;
	}
	const left = design.align === "left";
	const compiled = compileTitle(design, {
		text: left ? "Name" : "Title",
		...left ? { subtitle: "Role" } : {}
	}, frame);
	return serialize(compiled.graph, compiled.macro).setting;
}
const FORMAT = {
	GlobalOut: 2e4,
	Width: 1920,
	Height: 1080,
	UseFrameFormatSettings: 1
};
const MASK = {
	Filter: { fuid: "Fast Gaussian" },
	MaskWidth: 1920,
	MaskHeight: 1080,
	UseFrameFormatSettings: 1,
	ClippingMode: { fuid: "None" }
};
// src/captions.ts
const PAUSE = .6;
const LINGER = .3;
const SHORTEST = .6;
const endsSentence = (text) => /[.!?…]["')\]]*$/.test(text);
const endsClause = (text) => /[,;:]["')\]]*$/.test(text);
/**
* The transcript words a clip plays, on the timeline. A word belongs to the clip that plays its middle; its times are
* kept inside the clip. A clip played faster or slower stretches its words along with it.
*/
function clipSpeech(clip, words, mediaFps, timeline) {
	const scale = (clip.end - clip.start) / (clip.source_end - clip.source_start);
	const onTimeline = (seconds) => {
		const frame = clip.start + (seconds * mediaFps - clip.source_start) * scale;
		return (Math.min(Math.max(frame, clip.start), clip.end) - timeline.start_frame) / timeline.fps;
	};
	return {
		words: words.filter((word) => {
			const middle = (word.start + word.end) / 2 * mediaFps;
			return word.text.trim() && middle >= clip.source_start && middle < clip.source_end;
		}).map((word) => ({
			text: word.text.trim(),
			start: onTimeline(word.start),
			end: onTimeline(word.end)
		})),
		end: (clip.end - timeline.start_frame) / timeline.fps
	};
}
/**
* Spelling fixes, as heard → as written: one word each, matched without case or punctuation. A name heard wrong is
* the commonest mistake in a transcript, and on screen it is the most visible.
*/
function correctText(text, corrections) {
	const fixes = new Map(Object.entries(corrections).map(([heard, written]) => [heard.toLowerCase(), written]));
	if (fixes.size === 0) return text;
	return text.replace(/\S+/g, (word) => {
		const [, before = "", core = "", after = ""] = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u.exec(word) ?? [];
		const fix = fixes.get(core.toLowerCase());
		return fix === void 0 ? word : `${before}${fix}${after}`;
	});
}
const wordKey = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** For each written word, the index of the heard word it is, matched in order as a longest common subsequence, or -1. */
function matchWords(written, heard) {
	const same = (i, j) => written[i] !== "" && written[i] === heard[j];
	const after = Array.from({ length: written.length + 1 }, () => new Array(heard.length + 1).fill(0));
	for (let i = written.length - 1; i >= 0; i -= 1) for (let j = heard.length - 1; j >= 0; j -= 1) after[i][j] = same(i, j) ? after[i + 1][j + 1] + 1 : Math.max(after[i + 1][j], after[i][j + 1]);
	const match = written.map(() => -1);
	for (let i = 0, j = 0; i < written.length && j < heard.length;) if (same(i, j)) {
		match[i] = j;
		i += 1;
		j += 1;
	} else if (after[i + 1][j] >= after[i][j + 1]) i += 1;
	else j += 1;
	return match;
}
const NEAR = 5;
/**
* Captions from the subtitle track's text, timed by the words heard: the subtitles give only the text. A subtitle's
* words are matched in order to the heard words near it, after those an earlier subtitle took, and take their times. A word
* that matches none, because the user changed it, keeps its place among those that did: spread over its subtitle's
* time, then moved as the heard words around it were. A caption never runs across a subtitle or a cut.
*/
function subtitleCaptions(subtitles, speech, limits) {
	const heard = speech.flatMap((part) => part.words);
	const cuts = speech.map((part) => part.end);
	const written = [];
	let untaken = 0;
	subtitles.forEach((subtitle, s) => {
		const texts = subtitle.text.split(/\s+/).filter(Boolean);
		const near = [];
		for (let j = untaken; j < heard.length; j += 1) {
			const middle = (heard[j].start + heard[j].end) / 2;
			if (middle >= subtitle.end + NEAR) break;
			if (middle >= subtitle.start - NEAR) near.push(j);
		}
		const match = matchWords(texts.map(wordKey), near.map((j) => wordKey(heard[j].text)));
		const share = (subtitle.end - subtitle.start) / texts.length;
		texts.forEach((text, i) => {
			const j = near[match[i]];
			written.push({
				text,
				start: subtitle.start + i * share,
				end: subtitle.start + (i + 1) * share,
				subtitle: s,
				heard: j === void 0 ? void 0 : heard[j]
			});
			if (j !== void 0) untaken = j + 1;
		});
	});
	const anchors = written.filter((word) => word.heard);
	let passed = 0;
	const words = written.map(({ text, start, end, heard: found }) => {
		if (found) {
			passed += 1;
			return {
				text,
				start: found.start,
				end: found.end
			};
		}
		const before = anchors[passed - 1];
		const after = anchors[passed];
		const move = (at) => {
			if (before && after && after.start > before.start) return before.heard.start + (at - before.start) * (after.heard.start - before.heard.start) / (after.start - before.start);
			const nearest = before ?? after;
			return nearest ? at + nearest.heard.start - nearest.start : at;
		};
		return {
			text,
			start: move(start),
			end: move(end)
		};
	});
	const parts = [];
	words.forEach((word, i) => {
		const end = Math.min(...cuts.filter((cut) => cut > word.start));
		const part = parts.at(-1);
		if (part && written[i - 1].subtitle === written[i].subtitle && part.end === end) part.words.push(word);
		else parts.push({
			words: [word],
			end
		});
	});
	return groupCaptions(parts, limits);
}
/** Words split into at most `lines` lines of at most `chars` characters, as even as they go; null when they don't fit. */
function breakLines(words, lines, chars) {
	const length = (part) => part.reduce((sum, word, i) => sum + word.text.length + (i ? 1 : 0), 0);
	const greedy = [];
	for (const word of words) {
		const line = greedy.at(-1);
		if (line && length([...line, word]) <= chars) line.push(word);
		else greedy.push([word]);
	}
	if (greedy.length > lines) return null;
	if (greedy.length !== 2) return greedy;
	let best = greedy;
	for (let at = 1; at < words.length; at += 1) {
		const top = words.slice(0, at);
		const bottom = words.slice(at);
		const longest = Math.max(length(top), length(bottom));
		if (longest > chars) continue;
		const bestLongest = Math.max(length(best[0]), length(best[1]));
		if (longest < bestLongest || longest === bestLongest && length(top) < length(best[0])) best = [top, bottom];
	}
	return best;
}
/**
* Groups words into captions: at most `words` words on at most `lines` lines that fit. A caption ends at the end of a
* sentence, at a pause, at a comma once it is half full, and at a cut. It stays a moment after its last word.
*/
function groupCaptions(speech, limits) {
	const groups = [];
	for (const part of speech) {
		let current = [];
		const close = () => {
			if (current.length) groups.push({
				words: current,
				cut: part.end
			});
			current = [];
		};
		for (const word of part.words) {
			const last = current.at(-1);
			if (last) {
				const full = current.length >= limits.words || !breakLines([...current, word], limits.lines, limits.chars);
				const pause = word.start - last.end >= PAUSE;
				const clause = endsClause(last.text) && current.length >= Math.ceil(limits.words / 2);
				if (full || pause || endsSentence(last.text) || clause) close();
			}
			current.push(word);
		}
		close();
	}
	return groups.map((group, i) => {
		const first = group.words[0];
		const last = group.words.at(-1);
		const next = groups[i + 1]?.words[0].start ?? Number.POSITIVE_INFINITY;
		const end = Math.min(Math.max(last.end + LINGER, first.start + SHORTEST), next, group.cut);
		return {
			start: first.start,
			end,
			lines: breakLines(group.words, limits.lines, limits.chars) ?? [group.words]
		};
	});
}
// src/shorten.ts
/** About 5,000 tokens. */
const MAX_TOOL_OUTPUT_CHARS = 2e4;
const ITEM_LIMITS = [
	50,
	20,
	10,
	5,
	2
];
/** The most items of one list a shortened result shows. */
const MAX_LIST_ITEMS = ITEM_LIMITS[0];
/** A JSON result with its long lists capped, or a plain cut when it isn't JSON; null when it fits. */
function shortenText(text, max = MAX_TOOL_OUTPUT_CHARS) {
	if (text.length <= max) return null;
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return cut(text, max);
	}
	for (const limit of ITEM_LIMITS) {
		const shortened = JSON.stringify(capLists(parsed, limit));
		if (shortened.length <= max) return `${shortened}\n${NOTE}`;
	}
	return cut(JSON.stringify(capLists(parsed, ITEM_LIMITS.at(-1))), max);
}
const NOTE = "Linker-Edit shortened this result to save context. Ask again for a narrower part (one track, a range, a filter) to see what was left out.";
function cut(text, max) {
	return `${text.slice(0, max)}\n… ${text.length - max} more characters left out. ${NOTE}`;
}
function capLists(value, limit) {
	if (Array.isArray(value)) {
		const kept = value.slice(0, limit).map((item) => capLists(item, limit));
		return value.length > limit ? [...kept, `… ${value.length - limit} more items left out`] : kept;
	}
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capLists(item, limit)]));
	return value;
}
// src/tools.ts
const stock = (kind) => STOCK_NAMES.filter((name) => STOCK[name].kind === kind).join(", ");
const timelineRef = {
	type: "string",
	description: "The timeline's id or exact name. Leave out for the timeline open in Resolve."
};
const itemIds = {
	type: "array",
	items: { type: "string" },
	description: "Timeline item ids, as get_timeline lists them."
};
const mediaIds = {
	type: "array",
	items: { type: "string" },
	description: "Media pool item ids, as list_media or get_timeline list them."
};
const tools = [
	{
		name: "start_resolve",
		kind: "view",
		description: "Starts DaVinci Resolve when it isn't running, and opens this folder's project in it; in a setup thread it opens none, so list_projects can list Resolve's own projects. Use it when a tool says Resolve isn't running or sits at its Project Manager. Takes up to a few minutes. When the user may be working in another project, they are asked first.",
		inputSchema: {
			type: "object",
			properties: {}
		}
	},
	{
		name: "list_projects",
		kind: "read",
		description: "The projects visit_project can open. First the user's projects in Linker-Edit that have a Resolve project: name, brand, sub-brand, series, and whether it's open in Resolve now. Then, under resolve, the other projects in the library Resolve has open, each with its Project Manager folder, at most 50. Blackmagic Cloud projects aren't listed: only the user opens those. When Resolve isn't running, it says so: start_resolve, then list again.",
		inputSchema: {
			type: "object",
			properties: { name: {
				type: "string",
				description: "Lists only projects whose name contains this, ignoring case."
			} }
		}
	},
	{
		name: "visit_project",
		kind: "view",
		description: "Opens another project in Resolve to look at it, read only: one of the user's projects in Linker-Edit, or one in Resolve's library that list_projects lists. Until end_visit, the reading tools (list_timelines, get_timeline, study_timeline, list_media, get_clip_properties, get_transcription, view_frames, export_timeline) work on that project and every change is refused. The open project is saved first. Visit one after the other without going back in between.",
		inputSchema: {
			type: "object",
			properties: {
				project: {
					type: "string",
					description: "The project's name, as list_projects gives it."
				},
				folder: {
					type: "array",
					items: { type: "string" },
					description: "A project in Resolve's library: its folder, as list_projects gives it. Needed when two there share a name."
				}
			},
			required: ["project"]
		}
	},
	{
		name: "end_visit",
		kind: "view",
		description: "Ends a visit and opens the project again that was open before it. A visit also ends by itself when your turn ends.",
		inputSchema: {
			type: "object",
			properties: {}
		}
	},
	{
		name: "resolve_context",
		kind: "read",
		description: "What Resolve has open: its version and page, the project, its database and the current timeline with its frame rate and size.",
		inputSchema: {
			type: "object",
			properties: {}
		}
	},
	{
		name: "list_timelines",
		kind: "read",
		description: "Every timeline in the open project: id, name, frame rate, size, first and last frame, track counts, and which one is current.",
		inputSchema: {
			type: "object",
			properties: {}
		}
	},
	{
		name: "get_timeline",
		kind: "read",
		description: "A timeline's clips per track, its subtitles and its markers. Each clip has id, name, start and end (timeline frames, end exclusive), source_start and source_end (frames in its media) and media (a media pool id; \"media\" at the top maps ids to name, file path and fps). Each subtitle has id, start, end and text. Marker frames count from the timeline's first frame. Narrow long timelines with track_type, track and a frame range.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				track_type: {
					type: "string",
					enum: [
						"video",
						"audio",
						"subtitle"
					],
					description: "Only video, audio or subtitle tracks."
				},
				track: {
					type: "integer",
					description: "Only this track number, starting at 1."
				},
				from_frame: {
					type: "integer",
					description: "Only clips that end at or after this timeline frame."
				},
				to_frame: {
					type: "integer",
					description: "Only clips that start at or before this timeline frame."
				},
				properties: {
					type: "boolean",
					description: "Also return every clip's properties (transform, crop, opacity…), type, speed, linked clips, clip color, Fusion comps and effects, each track's on or off and channels, and each media's type and length in frames. Long."
				}
			}
		}
	},
	{
		name: "study_timeline",
		kind: "read",
		description: "Studies how a timeline is cut, to learn an editor's style: pace (cuts per minute and clip lengths, and how they change from the opening to the close), jump cuts and microcuts that take pauses out (how much each removes, and how much faster the talk plays than it was shot), punch-ins, reordering, speed changes, zoom, position and crop, B-roll and titles over the main track, each audio track's role and its J and L cuts, how much of each file is used, gaps, disabled clips, markers, transitions and effects. Every finding comes with its first cases, at seconds from the timeline's start. Long: one call per timeline.",
		inputSchema: {
			type: "object",
			properties: { timeline: timelineRef }
		},
		maxChars: 4e4
	},
	{
		name: "list_media",
		kind: "read",
		description: "The media pool: every bin's path (\"Master/Interviews\") and the clips with id, name, bin, type, file path, fps, frames, duration, resolution, start timecode and audio channels.",
		inputSchema: {
			type: "object",
			properties: {
				bin: {
					type: "string",
					description: "Only this bin and the bins inside it, by path (\"Master/Interviews\") or name."
				},
				search: {
					type: "string",
					description: "Only clips whose name or file path contains this, ignoring case."
				},
				limit: {
					type: "integer",
					description: "At most this many clips. Defaults to 200."
				}
			}
		}
	},
	{
		name: "get_clip_properties",
		kind: "read",
		description: "Media pool clips' properties as Resolve names them (\"FPS\", \"File Path\", \"Duration\", \"Video Codec\", \"Comments\"…).",
		inputSchema: {
			type: "object",
			properties: {
				media_ids: mediaIds,
				properties: {
					type: "array",
					items: { type: "string" },
					description: "Only these properties."
				}
			},
			required: ["media_ids"]
		}
	},
	{
		name: "get_transcription",
		kind: "read",
		description: "The transcript Resolve keeps on a media pool clip (made by transcribe_in_resolve or in Resolve), with timecodes. Says so while Resolve is still transcribing.",
		inputSchema: {
			type: "object",
			properties: {
				media_id: { type: "string" },
				words: {
					type: "boolean",
					description: "Also return each word's timecodes. Long."
				}
			},
			required: ["media_id"]
		}
	},
	{
		name: "set_current_timeline",
		kind: "view",
		description: "Opens a timeline in Resolve, so the user sees it. Changes nothing in it.",
		inputSchema: {
			type: "object",
			properties: { timeline: timelineRef },
			required: ["timeline"]
		}
	},
	{
		name: "create_timeline",
		kind: "write",
		description: "Makes a new, empty timeline with that name (a number is added when the name is taken) and opens it. Leave out the size and frame rate to use the project's.",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				width: { type: "integer" },
				height: { type: "integer" },
				frame_rate: {
					type: "number",
					description: "Frames per second, like 25, 29.97 or 59.94. The result has the rate Resolve set; refused_settings lists what it wouldn't take."
				},
				start_timecode: {
					type: "string",
					description: "Like \"01:00:00:00\"."
				},
				replaces: {
					type: "string",
					description: "When this is a new version of an existing timeline (like a tightened cut of it): that timeline's id or exact name. Once the user is happy with the new one, they can make it the main timeline."
				}
			},
			required: ["name"]
		}
	},
	{
		name: "duplicate_timeline",
		kind: "write",
		description: "Copies a timeline to a new one and opens the copy. Every clip on the copy has a new id: read them with get_timeline before changing clips. Once the user is happy with the copy, they can make it the main timeline.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				name: {
					type: "string",
					description: "Defaults to \"<timeline> copy\"."
				}
			}
		}
	},
	{
		name: "reframe",
		kind: "write",
		description: "Makes a vertical (1080 × 1920) or square (1080 × 1080) version of a timeline in one call: a copy named \"<timeline> vertical\" (or \"square\") at that size, opened, with every video clip zoomed to fill the frame and moved to its subject. Resolve's Smart Reframe follows the subject through each clip; a clip in clips is moved so the point you give is in the middle, as far as its picture reaches. Returns each clip's zoom and position, and its middle frame as an image to check. On a timeline already that size nothing is copied: only the clips in clips are moved again, or every clip without clips. Titles and generators stay as they are.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				shape: {
					type: "string",
					enum: ["vertical", "square"],
					description: "Defaults to \"vertical\"."
				},
				name: {
					type: "string",
					description: "For the copy. Defaults to \"<timeline> <shape>\"."
				},
				clips: {
					type: "array",
					description: "Clips to place by hand, by their id on timeline: where the subject is in the clip's own picture.",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							x: {
								type: "number",
								minimum: 0,
								maximum: 1,
								description: "From the picture's left edge, 0 to 1: 0.5 is the middle."
							},
							y: {
								type: "number",
								minimum: 0,
								maximum: 1,
								description: "From its top edge, 0 to 1. Defaults to 0.5."
							}
						},
						required: ["id", "x"]
					}
				},
				smart_reframe: {
					type: "boolean",
					description: "Defaults to true. Off, clips not in clips stay centred."
				}
			}
		}
	},
	{
		name: "add_clips",
		kind: "write",
		description: "Puts media pool clips on a timeline and opens it. Each clip takes the fields get_timeline returns, so a saved timeline's rows from the edit history (cuts.json, audio.json) can be passed back as they are. Without start a clip goes after the last one; clips with a source range and no start go back to back, each placed from the exact time before it so a run of pieces stays in time. A subtitle file (an .srt from import_media) goes on a subtitle track, its first subtitle at start and the rest after it as the file times them; the result lists each subtitle. one_channel lists the clips whose sound is on one channel only, as a mic plugged into one side records it.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				clips: {
					type: "array",
					items: {
						type: "object",
						properties: {
							media: {
								type: "string",
								description: "Media pool item id."
							},
							source_start: {
								type: "number",
								description: "First frame of the media to use. Without start, pass it unrounded (seconds × fps)."
							},
							source_end: {
								type: "number",
								description: "End frame in the media, as get_timeline reports it. A still image is source_end - source_start frames long."
							},
							start: {
								type: "number",
								description: "Timeline frame to place it at, counted as in get_timeline. A timeline begins at its start_frame, which is hardly ever 0."
							},
							track: {
								type: "integer",
								description: "Track number, starting at 1. Missing tracks are added."
							},
							type: {
								type: "string",
								enum: [
									"video",
									"audio",
									"both",
									"subtitle"
								],
								description: "Which part of the clip. Defaults to \"subtitle\" for a subtitle file and \"both\" for the rest."
							}
						},
						required: ["media"]
					}
				}
			},
			required: ["clips"]
		},
		timeout: 60
	},
	{
		name: "remove_clips",
		kind: "write",
		description: "Takes clips and subtitles off a timeline and opens it. Their media stays in the media pool.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				item_ids: itemIds,
				ripple: {
					type: "boolean",
					description: "Close the gaps they leave."
				}
			},
			required: ["item_ids"]
		}
	},
	{
		name: "set_clip_properties",
		kind: "write",
		description: "Sets clip properties on a timeline's clips and opens it, by Resolve's names: Pan, Tilt, ZoomX, ZoomY, Opacity, RotationAngle, CropLeft/Right/Top/Bottom, FlipX, FlipY, CompositeMode, AudioVolume (dB), AudioPan and more (get_scripting_docs section \"Looking up Timeline item properties\"). Pan and Tilt move clips in timeline pixels, except Tilt on a timeline whose shape isn't the project's: there one unit moves tilt_pixels_per_unit pixels, so divide the pixels you want by it. enabled turns clips on or off. speed changes how fast clips play and returns their new start and end.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				item_ids: itemIds,
				properties: {
					type: "object",
					description: "Like {\"ZoomX\": 1.2, \"ZoomY\": 1.2}."
				},
				fade_in: {
					type: "integer",
					minimum: 0,
					description: "Frames to fade in over: sound on an audio clip, from black on a video clip. 0 takes it away."
				},
				fade_out: {
					type: "integer",
					minimum: 0,
					description: "Frames to fade out over."
				},
				enabled: { type: "boolean" },
				speed: {
					type: "number",
					exclusiveMinimum: 0,
					description: "Percent: 200 plays twice as fast, 50 at half speed. A faster clip is trimmed to play the same part of its media and leaves a gap after it; a slower one keeps its length and plays less, unless ripple."
				},
				ripple: {
					type: "boolean",
					description: "With speed: the clip takes the length the new speed gives it, and the clips after it on its track move to close the gap or make room."
				},
				audio_channel: {
					type: "integer",
					minimum: 1,
					description: "Audio clips: plays this channel of the clip's file on both sides, for a mic recorded on one channel (add_clips' one_channel says which)."
				}
			},
			required: ["item_ids"]
		}
	},
	{
		name: "add_markers",
		kind: "write",
		description: "Adds markers to a timeline. Frames count from the timeline's first frame, as get_timeline reports markers.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				markers: {
					type: "array",
					items: {
						type: "object",
						properties: {
							frame: { type: "integer" },
							color: {
								type: "string",
								description: "Resolve's marker colors: \"Blue\", \"Cyan\", \"Green\", \"Yellow\", \"Red\", \"Pink\", \"Purple\", \"Fuchsia\", \"Rose\", \"Lavender\", \"Sky\", \"Mint\", \"Lemon\", \"Sand\", \"Cocoa\", \"Cream\". Defaults to Blue."
							},
							name: { type: "string" },
							note: { type: "string" },
							duration: {
								type: "integer",
								description: "In frames. Defaults to 1."
							}
						},
						required: ["frame"]
					}
				}
			},
			required: ["markers"]
		}
	},
	{
		name: "restore_timeline",
		kind: "write",
		description: "Rebuilds a timeline exactly as it was in a save of the edit history, as a new \"<name> (restored <commit>)\" timeline: its size, frame rate and start timecode, every clip on its track, clip properties, disabled clips and markers. Nothing that exists changes. When the saved timeline still exists, the restored one can replace it once the user approves. Titles, generators, color grades and effects aren't in the history; the result lists what was left out. Use this to undo or go back to a saved version.",
		inputSchema: {
			type: "object",
			properties: {
				commit: {
					type: "string",
					description: "The save's commit hash, from git log -- resolve or the user."
				},
				timeline: {
					type: "string",
					description: "The timeline's id or exact name in that save."
				}
			},
			required: ["commit", "timeline"]
		}
	},
	{
		name: "import_media",
		kind: "write",
		description: "Imports files on this computer into a media pool bin, made when missing (\"AI imports\" by default). Returns the new clips' ids.",
		inputSchema: {
			type: "object",
			properties: {
				paths: {
					type: "array",
					items: { type: "string" },
					description: "Absolute file paths."
				},
				bin: {
					type: "string",
					description: "Bin path under the media pool's root, like \"AI imports/Music\"."
				}
			},
			required: ["paths"]
		},
		timeout: 60
	},
	{
		name: "transcribe_in_resolve",
		kind: "write",
		description: "Starts Resolve's own transcription of media pool clips. Resolve stores the transcript on each clip, where the user sees it and can edit by text. Only when the user asks for transcripts in Resolve; the linker transcribe tool is faster for reading what is said.",
		inputSchema: {
			type: "object",
			properties: {
				media_ids: mediaIds,
				speakers: {
					type: "boolean",
					description: "Detect speakers too."
				}
			},
			required: ["media_ids"]
		}
	},
	{
		name: "view_frames",
		kind: "read",
		description: "Shows you frames as images, to see what footage looks like or to check your edit. Either timeline frames (Resolve renders the exact picture, with color and effects, then puts the playhead back), or moments of a media file in seconds. At most 12 frames per call.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				frames: {
					type: "array",
					items: { type: "integer" },
					description: "Timeline frames, like get_timeline's start."
				},
				file: {
					type: "string",
					description: "Instead of a timeline: an absolute media file path (list_media's file_path)."
				},
				seconds: {
					type: "array",
					items: { type: "number" },
					description: "With file: moments in seconds from the file's start."
				}
			}
		},
		timeout: 60
	},
	{
		name: "find_silences",
		kind: "read",
		description: "Finds the silent stretches in media files on this computer, from their audio, to cut silences and pauses. Returns per file its duration and the silent ranges in seconds from the file's start (source frame = seconds × the clip's fps), plus the \"speech\" ranges between them. Fast: no transcription.",
		inputSchema: {
			type: "object",
			properties: {
				files: {
					type: "array",
					items: { type: "string" },
					description: "Absolute file paths (list_media's file_path)."
				},
				min_silence: {
					type: "number",
					description: "Shortest pause to report, in seconds. Defaults to 0.5."
				},
				threshold_db: {
					type: "number",
					description: "Quieter than this counts as silence, in dB. Defaults to -35; use -45 for quiet rooms, -25 for noisy ones."
				},
				padding: {
					type: "number",
					description: "Seconds of each silence kept next to speech, so cuts don't clip words. Defaults to 0.1."
				},
				speech_band: {
					type: "boolean",
					description: "Listens only to a voice's frequencies, about 300 to 3400 Hz, so bass from music or a PA, rumble and wind don't count as sound. For loud places such as festivals and events, when it finds no silences otherwise; still none, with threshold_db -30 too. Noise in the voice's own range, such as a talking crowd, still counts."
				}
			},
			required: ["files"]
		}
	},
	{
		name: "export_timeline",
		kind: "read",
		description: "Writes a timeline to an interchange file in the project's working folder (exports/): OTIO, EDL, FCPXML, FCP 7 XML, AAF, CSV or DRT. Changes nothing in Resolve. An OTIO you edit can come back as a new timeline with import_timeline.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				format: {
					type: "string",
					enum: [
						"otio",
						"edl",
						"fcpxml",
						"fcp7xml",
						"aaf",
						"csv",
						"drt"
					],
					description: "Defaults to \"otio\"."
				},
				name: {
					type: "string",
					description: "File name without extension. Defaults to the timeline's name."
				}
			}
		}
	},
	{
		name: "import_timeline",
		kind: "write",
		description: "Makes a new timeline from an OTIO, EDL, FCPXML, FCP 7 XML or AAF file, linked to clips already in the media pool, and opens it. Useful for edits easier to write as a file than clip by clip.",
		inputSchema: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "The file: absolute, or relative to the working folder."
				},
				name: { type: "string" },
				import_media: {
					type: "boolean",
					description: "Also import the media files it names into the media pool. Off by default."
				}
			},
			required: ["path", "name"]
		},
		timeout: 60
	},
	{
		name: "add_title",
		kind: "write",
		description: "Adds a Fusion title (Text+ by default) with your text to a timeline from a frame for a length, with no animation. It goes on the top video track named \"Titles\", or a new top track when that one is locked or taken then; no other clip moves. For an animated lower third or title card, use add_animated_title.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				text: { type: "string" },
				frame: {
					type: "integer",
					description: "Timeline frame to start at. Defaults to the playhead."
				},
				duration: {
					type: "integer",
					minimum: 1,
					description: "In frames. Defaults to Resolve's standard 5 seconds."
				},
				title: {
					type: "string",
					description: "Another Fusion title by its name in Resolve's Effects library. Defaults to \"Text+\"."
				},
				size: {
					type: "number",
					description: "Text+ size, 0 to 0.5; Resolve's default is 0.08."
				},
				font: { type: "string" }
			},
			required: ["text"]
		}
	},
	{
		name: "add_animated_title",
		kind: "write",
		description: `Adds an animated lower third (a name, and a role under it) or title card (up to about six words) to a timeline, from any frame for any length, in a design: a stock one (${stock("title")}) or one saved with save_design. It is a Fusion title the user can change on Resolve's Fusion page: its text, font, size, colors and keyframes. It goes on the top video track named "Titles", or a new top track when that one is locked or taken then, and keeps to the part of the frame a phone's buttons don't cover. lower_third: left, low in the frame, a yellow bar beside it. title: big capitals in the middle. Both slide in: each part rises into place from behind its own edge and drops away at the end. The way out stays at the end when the title is trimmed. The result gives frames to check with view_frames.`,
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				text: {
					type: "string",
					description: "The name on a lower third, or the title's words."
				},
				subtitle: {
					type: "string",
					description: "The smaller line under it: a lower third's role, or a line under a title."
				},
				design: {
					type: "string",
					description: "A stock design or a saved one, by name. Defaults to \"lower_third\"."
				},
				frame: {
					type: "integer",
					description: "The timeline frame it starts at."
				},
				duration: {
					type: "integer",
					description: "In frames, the way in and out included. Defaults to enough to read it twice: about 2 seconds plus a third of a second per word, plus the animations."
				},
				position: {
					type: "number",
					description: "Where it sits for this title only, in the part of the frame safe for text: 0 its top, 1 its bottom. Defaults to the design's."
				}
			},
			required: ["text", "frame"]
		}
	},
	{
		name: "add_fusion",
		kind: "write",
		description: `Adds any Fusion animation to a timeline as a Fusion comp the user can open and change on the Fusion page, never as rendered video: shapes, backgrounds, particles, text animated per character, logo reveals, glitches, or an effect on a clip such as a zoom, a shake or a mask reveal. Read the fusion-animation skill first: it has the graph format, Fusion's tool and input ids, keyframes and expressions, and worked graphs. The graph names its tools by Fusion's RegID with their inputs; one tool is its output, and controls name inputs for values (and the Inspector of a saved design). Pass a graph, or the name of a graph design saved with save_design, with values for its controls. On a clip, the graph goes into the clip's own Fusion comp and reads its picture as MediaIn1, replacing the clip's earlier add_fusion effect; anywhere else, it goes on a new Fusion clip from a frame for a length, on a top video track named "Graphics" by default. Keyframes count from the clip's first frame, 0. The result says which tools Fusion didn't make and which inputs it doesn't have: fix those, then look at the frames it names with view_frames.`,
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				graph: {
					type: "object",
					description: "The animation: {\"tools\": {name: {\"type\": RegID, \"inputs\": {id: value}}}, \"output\": a tool's name, \"controls\": [{\"tool\", \"input\", \"name\"}]}. The fusion-animation skill has the format.",
					properties: {
						tools: {
							type: "object",
							additionalProperties: {
								type: "object",
								properties: {
									type: { type: "string" },
									inputs: { type: "object" }
								},
								required: ["type"]
							}
						},
						output: { type: "string" },
						controls: {
							type: "array",
							items: { type: "object" },
							description: "Inputs that values set by name, in the Inspector of a saved design: {\"tool\", \"input\": an input id or a list of them for a row, \"name\"}."
						},
						ease: { type: "string" }
					},
					required: ["tools", "output"]
				},
				design: {
					type: "string",
					description: "A graph design saved with save_design, by name, in place of graph."
				},
				values: {
					type: "object",
					description: "Values for the graph's controls by name, for this placement only: a number, text, a point [x, y], or a list for a control that sets several inputs."
				},
				target: {
					type: "object",
					description: "Where it goes: {\"clip\": a video clip's id from get_timeline} for an effect on that clip, or {\"frame\": the timeline frame it starts at, \"duration\": frames, \"track\": a video track's name, \"Graphics\" by default}.",
					properties: {
						clip: { type: "string" },
						frame: { type: "integer" },
						duration: { type: "integer" },
						track: { type: "string" }
					}
				}
			},
			required: ["target"]
		},
		timeout: 60
	},
	{
		name: "save_design",
		kind: "view",
		description: `Saves a design of your own for add_animated_title (a title design), add_captions (a caption design) or add_fusion (a graph design: pass its graph, as add_fusion takes one, and nothing else), or changes one you saved: its look and how it comes in and goes out. It starts from based_on, which also sets its kind, or from the saved design of that name, or from lower_third, and every field you pass changes it. Motions: ${Object.keys(MOTIONS).join(", ")}, or effects of your own that Fusion animates natively, together: fade, slide (from a direction, by a distance or from behind its own edge), scale (from a size), and for titles write_on (letter by letter), each part taking seconds or frames of the timeline at a pace (easing), and for titles stagger seconds apart. A caption design also sets the words and lines on screen at once, the color of the word being said, and whether words appear as they are said. It is kept on this computer for every project, and Resolve lists it in its Effects library under "${DESIGNS_FOLDER}" after its next restart. The result is the whole design. Nothing is added to a timeline.`,
		inputSchema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Its name, up to 60 characters: the user sees it in Resolve's Effects library. Not a stock design's."
				},
				based_on: {
					type: "string",
					description: `A stock design or a saved one to start from. Titles: ${stock("title")}. Captions: ${stock("caption")}.`
				},
				graph: {
					type: "object",
					description: "A graph design's whole graph, as add_fusion takes it. Its controls become the design's values."
				},
				...DESIGN_SCHEMA
			},
			required: ["name"]
		}
	},
	{
		name: "add_captions",
		kind: "write",
		description: `Adds captions to a timeline. First as Resolve's own subtitles, which Resolve Studio makes from the timeline's audio onto a subtitle track where the user can edit the text; subtitles already on the timeline are kept as they are, edits included. With no design that is all, and tell_user in the result says what to tell the user. With a design, it also transcribes the speech on an audio track (cached), times the subtitles' words by it, and adds each caption as a Fusion title in that design on a top video track named "Captions": the word being said in the design's highlight color, words appearing as they are said if the design says so. The subtitle track is then turned off so they don't show twice. Captions keep to the part of the frame a phone's buttons don't cover and never run across a cut. Stock designs: ${stock("caption")}; or one saved with save_design. Only when the user or the rules ask for captions. The result lists each caption at its timeline frames, and the ids of the caption clips.`,
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				design: {
					type: "string",
					description: "A caption design, stock or saved, by name. Leave out for Resolve's own subtitles only."
				},
				track: {
					type: "integer",
					description: "The audio track with the speech, for timing captions in a design. Defaults to 1."
				},
				language: {
					type: "string",
					description: "Spoken language as a Whisper code such as \"en\" or \"nl\", for the subtitles and the transcript. Leave out to detect it."
				},
				corrections: {
					type: "object",
					additionalProperties: { type: "string" },
					description: "Words heard wrong, as heard → as written, one word each: {\"farret\": \"Ferret\"}. Names and numbers first. They are fixed on the subtitle track too."
				},
				from_frame: {
					type: "integer",
					description: "Only captions from this timeline frame on. Resolve subtitles the whole timeline."
				},
				to_frame: {
					type: "integer",
					description: "Only captions up to this timeline frame."
				}
			}
		}
	},
	{
		name: "set_tracks",
		kind: "write",
		description: "Names, turns on or off, and locks a timeline's tracks, and opens it. Tracks that don't exist yet are added.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				tracks: {
					type: "array",
					items: {
						type: "object",
						properties: {
							type: {
								type: "string",
								enum: [
									"video",
									"audio",
									"subtitle"
								]
							},
							index: {
								type: "integer",
								description: "From 1."
							},
							name: { type: "string" },
							enabled: { type: "boolean" },
							locked: { type: "boolean" }
						},
						required: ["type", "index"]
					}
				}
			},
			required: ["tracks"]
		}
	},
	{
		name: "remove_markers",
		kind: "write",
		description: "Removes markers from a timeline, by frame or by color (\"All\" for every one).",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				frames: {
					type: "array",
					items: { type: "integer" }
				},
				color: { type: "string" }
			}
		}
	},
	{
		name: "set_color",
		kind: "write",
		description: "Grades a timeline's clips: a LUT or a CDL on a node of each, or copy_from another clip's grade onto them (to match shots).",
		inputSchema: {
			type: "object",
			properties: {
				timeline: timelineRef,
				item_ids: itemIds,
				lut: {
					type: "string",
					description: "LUT file: absolute, or relative to Resolve's LUT folder (Resolve's list_luts shows them)."
				},
				cdl: {
					type: "object",
					description: "Each of slope, offset and power is one number or [r, g, b].",
					properties: {
						slope: {},
						offset: {},
						power: {},
						saturation: { type: "number" }
					}
				},
				node: {
					type: "integer",
					description: "Node number for lut and cdl. Defaults to 1."
				},
				copy_from: {
					type: "string",
					description: "Timeline item id whose grade to copy."
				}
			},
			required: ["item_ids"]
		}
	},
	{
		name: "organize_media",
		kind: "write",
		description: "Organizes media pool clips without deleting anything: moves them into a bin (made when missing), sets their clip color, adds a flag, and writes metadata such as \"Comments\", \"Keywords\", \"Description\", \"Scene\", \"Shot\" or \"Take\". Good for marking selects.",
		inputSchema: {
			type: "object",
			properties: {
				media_ids: mediaIds,
				bin: {
					type: "string",
					description: "Bin path, like \"Selects/Interviews\"."
				},
				clip_color: {
					type: "string",
					description: "\"Orange\", \"Apricot\", \"Yellow\", \"Lime\", \"Olive\", \"Green\", \"Teal\", \"Navy\", \"Blue\", \"Purple\", \"Violet\", \"Pink\", \"Tan\", \"Beige\", \"Brown\", \"Chocolate\"."
				},
				flag: {
					type: "string",
					description: "Flag color, like \"Green\" or \"Red\"."
				},
				metadata: {
					type: "object",
					description: "Like {\"Comments\": \"Best take\", \"Keywords\": \"interview, outdoor\"}."
				}
			},
			required: ["media_ids"]
		}
	},
	{
		name: "detect_scene_cuts",
		kind: "write",
		description: "Has Resolve cut a timeline's clips where the scene changes, to split long recordings into shots. Waits until Resolve is done.",
		inputSchema: {
			type: "object",
			properties: { timeline: timelineRef }
		}
	},
	{
		name: "render_options",
		kind: "read",
		description: "What render_timeline can use: Resolve's render presets, file formats, and the codecs of one format.",
		inputSchema: {
			type: "object",
			properties: { format: {
				type: "string",
				description: "Format to list codecs for, like \"mp4\" or \"mov\"."
			} }
		}
	},
	{
		name: "render_timeline",
		kind: "write",
		description: "Renders a timeline to a file, by default an H.264 MP4 at the timeline's size in the working folder's renders/ folder, and waits until it's done. Puts Resolve's timeline, page and render settings back after. Use a preset, or format, codec and size, and optionally a frame range. Pass loudness to deliver at a loudness target, which Resolve itself can't: the brand's, or -14 LUFS and -1 dBTP for YouTube and streaming.",
		inputSchema: {
			type: "object",
			properties: {
				timeline: {
					type: "string",
					description: "The timeline's id or exact name. Leave out for the one open in Resolve."
				},
				preset: {
					type: "string",
					description: "One of Resolve's render presets (render_options)."
				},
				format: {
					type: "string",
					description: "Like \"mp4\" or \"mov\"."
				},
				codec: {
					type: "string",
					description: "Like \"H264\", \"H265\" or \"ProRes422HQ\" (render_options)."
				},
				width: { type: "integer" },
				height: { type: "integer" },
				from_frame: {
					type: "integer",
					description: "First timeline frame to render."
				},
				to_frame: {
					type: "integer",
					description: "Last timeline frame to render."
				},
				audio_only: { type: "boolean" },
				name: {
					type: "string",
					description: "File name without extension. Defaults to the timeline's name."
				},
				dir: {
					type: "string",
					description: "Absolute output folder. Defaults to renders/ in the working folder."
				},
				loudness: {
					type: "object",
					description: "After rendering, ffmpeg measures the sound and brings it to this target: one gain change when that keeps true peaks under true_peak, otherwise loudnorm's limiter and compression (\"dynamic\"). The picture is copied untouched; the sound is encoded again. Returns the loudness before and after.",
					properties: {
						lufs: {
							type: "number",
							description: "Integrated loudness, like -14."
						},
						true_peak: {
							type: "number",
							description: "Highest true peak in dBTP. Defaults to -1."
						}
					},
					required: ["lufs"]
				}
			}
		}
	}
];
const RESOLVE_TOOLS = tools;
/** The app's own: they work with which project Resolve has open, which no script may change. */
const APP_TOOLS = /* @__PURE__ */ new Set([
	"start_resolve",
	"list_projects",
	"visit_project",
	"end_visit"
]);
function findResolveTool(name) {
	return tools.find((tool) => tool.name === name);
}
// src/run.ts
const MAX_FRAMES = 12;
const CAPTIONS_PER_SCRIPT = 10;
const EXTENSIONS = {
	otio: "otio",
	edl: "edl",
	fcpxml: "fcpxml",
	fcp7xml: "xml",
	aaf: "aaf",
	csv: "csv",
	drt: "drt"
};
const IMPORTABLE = /* @__PURE__ */ new Set([
	".otio",
	".edl",
	".fcpxml",
	".xml",
	".aaf"
]);
const text = (value) => typeof value === "string" && value.trim() ? value : void 0;
const num = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
const numbers = (value) => Array.isArray(value) ? value.filter((item) => typeof item === "number" && Number.isFinite(item)) : [];
const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
const safeName = (name) => name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "timeline";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ffmpegOf = (context) => (context.ffmpeg ?? ffmpegOnPath)();
const RESOLVE_LANGUAGES = new Map([...`af AFRIKAANS ar ARABIC hy ARMENIAN az AZERBAIJANI be BELARUSIAN bs BOSNIAN bg BULGARIAN yue CANTONESE ca CATALAN
    hr CROATIAN cs CZECH da DANISH nl DUTCH en ENGLISH et ESTONIAN fi FINNISH fr FRENCH gl GALICIAN de GERMAN el GREEK
    he HEBREW hi HINDI hu HUNGARIAN is ICELANDIC id INDONESIAN it ITALIAN ja JAPANESE kn KANNADA kk KAZAKH ko KOREAN
    lv LATVIAN lt LITHUANIAN mk MACEDONIAN ms MALAY zh MANDARIN_SIMPLIFIED mi MAORI mr MARATHI my MYANMAR ne NEPALI
    no NORWEGIAN nn NORWEGIAN fa PERSIAN pl POLISH pt PORTUGUESE ro ROMANIAN ru RUSSIAN sr SERBIAN sk SLOVAK
    sl SLOVENIAN es SPANISH sw SWAHILI sv SWEDISH tl TAGALOG ta TAMIL th THAI tr TURKISH uk UKRAINIAN ur URDU
    vi VIETNAMESE cy WELSH`.matchAll(/(\S+)\s+(\S+)/g)].map(([, code, name]) => [code, `AUTO_CAPTION_${name}`]));
const BASE_LANGUAGES = new Set(`DANISH DUTCH ENGLISH FINNISH FRENCH GERMAN HINDI INDONESIAN ITALIAN JAPANESE KOREAN MALAY MANDARIN_SIMPLIFIED NORWEGIAN
  POLISH PORTUGUESE ROMANIAN RUSSIAN SPANISH SWEDISH TAMIL THAI TURKISH VIETNAMESE`.split(/\s+/).map((name) => `AUTO_CAPTION_${name}`));
const languageSetting = (code) => {
	const name = code && RESOLVE_LANGUAGES.get(code.trim().toLowerCase());
	if (!name) return {};
	return BASE_LANGUAGES.has(name) ? { SUBTITLE_LANGUAGE: name } : {
		SUBTITLE_LANGUAGE: name,
		SUBTITLE_EXTENDED_LANGUAGE_SUPPORT: true
	};
};
/**
* The timeline's own Resolve subtitles: those already on it, with the user's edits, or new ones Resolve makes from its
* audio. Corrections are made on the subtitle track itself, so it stays the text of record.
*/
async function textOfRecord(connection, args, fixes, context) {
	let read = await connection.runScript("subtitles", {
		...args,
		make: true
	}, 30);
	const kept = read.subtitles.length > 0;
	const started = Date.now();
	const stuckMs = context.stuckMs ?? 6e4;
	const running = () => /^(Initializing|Analyzing|Cancelling)$/.test(read.job.JobStatus ?? "");
	while (read.subtitles.length === 0 && running() && Date.now() < started + 18e5) {
		if (context.signal?.aborted) throw new Error("Stopped by the user while Resolve was still making subtitles.");
		if (read.job.JobStatus === "Initializing" && Date.now() - started >= stuckMs) return { missing: `Resolve's subtitle job stayed at Initializing for ${Math.round(stuckMs / 1e3)} seconds, so Linker-Edit stopped waiting for it. No script can cancel it: if Resolve shows its subtitle dialog, the user cancels it there. Subtitles it still makes go on a subtitle track: under captions in a design, turn that track off so the words don't show twice.` };
		await sleep(context.pollMs ?? 2e3);
		read = await connection.runScript("subtitles", args, 30);
	}
	if (read.subtitles.length === 0 || read.track === null) return { missing: read.refused ?? read.job.Error ?? (running() ? "Resolve was still making subtitles after 30 minutes." : "Resolve found no speech to subtitle.") };
	const track = read.track;
	const fixed = (item) => correctText(item.text, fixes);
	const renames = Object.fromEntries(read.subtitles.filter((item) => fixed(item) !== item.text).map((item) => [item.id, fixed(item)]));
	if (Object.keys(renames).length) read = await connection.runScript("subtitles", {
		...args,
		renames
	}, 30);
	return {
		...read,
		track,
		kept,
		uncorrected: read.subtitles.filter((item) => fixed(item) !== item.text).length
	};
}
/**
* Builds graphs on a timeline with place_fusion.py, tool by tool, each under its name. Overlays go on the track `track`,
* or on the top track named track_name.
*/
async function placeFusion(connection, target, placements) {
	const built = placements.map(({ graph, ...rest }) => ({
		...rest,
		build: build(graph)
	}));
	return connection.runScript("place_fusion", {
		...target,
		placements: built
	}, 60);
}
/** Fusion didn't make these of a graph's tools, as a sentence; empty when it made them all. */
const notMade = (placed) => placed.missing?.length ? ` Fusion didn't make ${placed.missing.join(", ")}.` : "";
/** add_fusion's graph: a clip has one, which the next add_fusion on it replaces. */
const GRAPH_MACRO = "LinkerFusion";
/** add_fusion's target: a clip by id, or a new clip from a frame for a length on a named track. */
function fusionTarget(value) {
	const { clip, frame, duration, track, ...rest } = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	const name = track === void 0 ? "Graphics" : typeof track === "string" && track.trim() && track.length <= 60 ? track.trim() : null;
	if (typeof clip === "string" && clip && frame === void 0 && duration === void 0 && track === void 0 && !Object.keys(rest).length) return { clip };
	if (clip === void 0 && Number.isInteger(frame) && Number.isInteger(duration) && duration > 0 && name && !Object.keys(rest).length) return {
		frame,
		duration,
		track: name
	};
	throw new Error("target is {\"clip\": a video clip's id}, or {\"frame\": timeline frame, \"duration\": frames, \"track\": a track name}.");
}
/** Up to six frames to look at, from the first: the first, each keyframe, and the last. */
function framesToCheck(graph, length) {
	const all = [.../* @__PURE__ */ new Set([
		0,
		...keyFrames(graph).filter((frame) => frame < length),
		length - 1
	])].sort((a, b) => a - b);
	return all.length <= 6 ? all : [
		0,
		1,
		2,
		3,
		4,
		5
	].map((i) => all[Math.round(i * (all.length - 1) / 5)]);
}
/** What Fusion didn't take of placed macros, for the agent to fix; empty when it took everything. */
function notTaken(placed) {
	const missing = [...new Set(placed.flatMap((each) => each.missing ?? []))];
	const unknown = Object.fromEntries(placed.flatMap((each) => Object.entries(each.unknown ?? {})));
	const unread = [...new Set(placed.flatMap((each) => each.unread ?? []))];
	return {
		...missing.length ? { missing_tools: missing } : {},
		...Object.keys(unknown).length ? { unknown_inputs: unknown } : {},
		...unread.length ? { inputs_not_checked: unread } : {}
	};
}
/** add_captions' corrections: heard → written, one word each. */
function corrections(value) {
	if (value === void 0) return {};
	const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : null;
	if (!entries || entries.some(([heard, written]) => typeof written !== "string" || /\s/.test(heard.trim()))) throw new Error("corrections maps a word as heard to how it is written, one word each: {\"farret\": \"Ferret\"}.");
	return Object.fromEntries(entries.map(([heard, written]) => [heard.trim(), written.trim()]));
}
function existingFile(file, base) {
	const full = path.resolve(base, file);
	if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`There is no file ${file} on this computer.`);
	return full;
}
/** reframe's clips: where the agent saw each one's subject. */
function subjectsOf(value) {
	const subjects = /* @__PURE__ */ new Map();
	for (const clip of Array.isArray(value) ? value : []) {
		const point = {
			x: clip?.x,
			y: clip?.y ?? .5
		};
		const fraction = (n) => typeof n === "number" && n >= 0 && n <= 1;
		if (typeof clip?.id !== "string" || !fraction(point.x) || !fraction(point.y)) throw new Error("Each of clips is {id, x, y}: x and y are fractions of the picture from its top left, 0 to 1.");
		subjects.set(clip.id, point);
	}
	return subjects;
}
/** Timeline frames as Resolve renders them, made small for the agent to see. */
async function timelineStills(connection, context, timeline, frames) {
	const dir = framesDir(context.framesRoot ?? path.join(os.tmpdir(), "linker-edit-frames"));
	const stills = await connection.runScript("timeline_stills", {
		timeline,
		frames,
		dir: dir.replaceAll("\\", "/")
	}, 60);
	let ffmpeg = null;
	try {
		ffmpeg = ffmpegOf(context);
	} catch {}
	const shown = [];
	for (const still of stills.stills) {
		const exported = still.ok && fs.existsSync(still.file);
		shown.push({
			frame: still.frame,
			ok: exported,
			file: exported ? await shrinkImage(ffmpeg, still.file) : null
		});
	}
	return {
		timeline: stills.timeline,
		frames: shown
	};
}
/** Runs Resolve's Smart Reframe on one clip and waits for it: "done", "unavailable" in this Resolve, or what went wrong. */
async function smartReframe(connection, timeline, item, context) {
	if (context.signal?.aborted) throw new Error("Stopped by the user while Resolve's Smart Reframe was running.");
	let started = null;
	try {
		started = await connection.runScript("smart_reframe_start", {
			timeline,
			item_id: item
		}, 60);
	} catch (error) {
		if (!(error instanceof ResolveError && error.kind === "timeout")) throw error;
	}
	if (started?.ok === null) return "unavailable";
	if (started?.ok === false) return "Resolve couldn't reframe this clip";
	const deadline = Date.now() + 6e5;
	let status = started?.status ?? {};
	for (;;) {
		if (!/^(Initializing|Analyzing)$/.test(status.JobStatus ?? "Analyzing")) break;
		if (context.signal?.aborted) throw new Error("Stopped by the user while Resolve's Smart Reframe was running.");
		if (Date.now() > deadline) return "still running after 10 minutes";
		await sleep(context.pollMs ?? 2e3);
		status = await connection.runScript("smart_reframe_status", {}, 10);
	}
	return /^(Complete|Inactive)$/.test(status.JobStatus ?? "") ? "done" : status.Error ?? `it ended ${status.JobStatus}`;
}
/** Tools that do part or all of their work in Node, around Resolve's scripts. */
const HANDLERS = {
	get_timeline(connection, input) {
		return connection.runScript("tool_get_timeline", {
			...input,
			shown: {
				rows: MAX_LIST_ITEMS,
				chars: MAX_TOOL_OUTPUT_CHARS
			}
		}, 30);
	},
	async list_media(connection, input) {
		const search = text(input.search);
		return connection.runScript("tool_list_media", {
			...input,
			...search ? { search: [.../* @__PURE__ */ new Set([search.normalize("NFC"), search.normalize("NFD")])] } : {}
		}, 30);
	},
	async add_clips(connection, input, context) {
		const { files, ...result } = await connection.runScript("tool_add_clips", input, 60);
		const heard = Map.groupBy(result.added.filter((item) => item.type === "audio" && item.media), (item) => item.media);
		let ffmpeg;
		try {
			ffmpeg = ffmpegOf(context);
		} catch {
			return result;
		}
		const oneChannel = (await Promise.all([...heard].map(async ([media, items]) => {
			const file = files[media];
			const channel = file && fs.existsSync(file) ? soundChannel(await channelPeaks(ffmpeg, file)) : null;
			return channel ? [{
				media,
				channel,
				item_ids: items.map((item) => item.id)
			}] : [];
		}))).flat();
		if (oneChannel.length === 0) return result;
		return {
			...result,
			one_channel: oneChannel,
			note: "These clips' sound is on one channel only, so it plays on one side. set_clip_properties with their item_ids and audio_channel plays it on both."
		};
	},
	async duplicate_timeline(connection, input, context) {
		const result = await connection.runScript("tool_duplicate_timeline", input, 30);
		context.newVersion?.(result.id, result.copied_from);
		return result;
	},
	async create_timeline(connection, input, context) {
		const result = await connection.runScript("tool_create_timeline", input, 30);
		if (result.replaces) context.newVersion?.(result.id, result.replaces);
		return result;
	},
	async add_animated_title(connection, input, context) {
		const words = text(input.text);
		if (!words) throw new Error("Pass the title's text.");
		const found = findDesign(context.titlesDir ?? fusionTitlesDir(), text(input.design) ?? "lower_third", "title");
		const position = input.position === void 0 ? {} : { position: input.position };
		const design = changeDesign(found, found.name, position);
		const start = num(input.frame);
		if (start === void 0 || !Number.isInteger(start)) throw new Error("Pass frame: the timeline frame the title starts at.");
		const duration = num(input.duration);
		if (duration !== void 0 && !(Number.isInteger(duration) && duration > 0)) throw new Error("duration is a whole number of frames.");
		const read = await connection.runScript("tool_get_timeline", {
			timeline: input.timeline,
			track_type: "video",
			from_frame: start,
			to_frame: start
		}, 30);
		const frame = {
			width: Number(read.width),
			height: Number(read.height),
			fps: Number.parseFloat(String(read.frame_rate))
		};
		if (!(frame.width > 0 && frame.height > 0 && frame.fps > 0)) throw new Error("Resolve didn't say this timeline's size and frame rate.");
		if (start < read.start_frame) throw new Error(`frame counts on the timeline, which starts at frame ${read.start_frame}.`);
		const compiled = compileTitle(design, {
			text: words,
			subtitle: text(input.subtitle)
		}, frame, duration);
		const title = (await placeFusion(connection, {
			timeline: read.id,
			track_name: "Titles"
		}, [{
			graph: compiled.graph,
			macro: compiled.macro,
			start,
			frames: compiled.frames
		}])).placed[0];
		if (!title.built) throw new Error(`Resolve added a Text+ title at frame ${start} (id ${title.id}) but didn't take the design into it.${notMade(title)} Take it off with remove_clips.`);
		const check = [
			compiled.still.from,
			Math.floor(compiled.frames / 2),
			compiled.still.to - 1
		].map((offset) => start + offset);
		return {
			timeline: read.name,
			id: title.id,
			track: title.track,
			start: title.start,
			end: title.end,
			design: design.name,
			lines: compiled.lines,
			...title.notes.length ? { notes: title.notes } : {},
			...notTaken([title]),
			check: `Look with view_frames at ${check.join(", ")}: in place after the way in, the middle, and the last frame before the way out.`
		};
	},
	async save_design(_connection, input, context) {
		const name = designName(input.name);
		if (STOCK_NAMES.some((stock) => stock.toLowerCase() === name.toLowerCase())) throw new Error(`${name} is a stock design. Give yours its own name, with based_on: "${name}".`);
		const titlesDir = context.titlesDir ?? fusionTitlesDir();
		const based = text(input.based_on);
		const { name: _name, based_on: _based, ...fields } = input;
		if (input.graph !== void 0) {
			const { graph: _graph, ...others } = fields;
			if (based || Object.keys(others).length) throw new Error(`A graph design is its name and graph, without ${[...based ? ["based_on"] : [], ...Object.keys(others)].join(", ")}.`);
			const graph = parseGraph(input.graph);
			const files = saveDesign(titlesDir, {
				kind: "graph",
				name,
				graph
			}, serialize(graph, GRAPH_MACRO).setting);
			const controls = graph.controls.map((control) => control.name);
			return {
				design: name,
				kind: "graph",
				...controls.length ? { controls } : {},
				files,
				note: `add_fusion takes design "${name}" from now on, in every project on this computer${controls.length ? ", with values for its controls" : ""}. Resolve lists it under "${DESIGNS_FOLDER}" in its Effects library, ${readsPicture(graph) ? "Effects" : "Titles"}, after its next restart, for the user to drag in by hand.`
			};
		}
		const saved = savedDesigns(titlesDir).find((design) => design.kind !== "graph" && design.name.toLowerCase() === name.toLowerCase());
		const base = based ? findDesign(titlesDir, based) : saved ?? STOCK.lower_third;
		if (base.kind === "graph") throw new Error(`"${base.name}" is a graph design: pass graph to save one.`);
		const design = changeDesign(base, name, fields);
		return {
			design,
			files: saveDesign(titlesDir, design, librarySetting(design)),
			note: `add_animated_title takes design "${name}" from now on, in every project on this computer. Resolve lists it under "${DESIGNS_FOLDER}" in its Effects library, Titles, after its next restart, for the user to drag in by hand.`
		};
	},
	async add_fusion(connection, input, context) {
		if (input.graph === void 0 === (input.design === void 0)) throw new Error("Pass graph, or design: a graph design saved with save_design.");
		const name = text(input.design);
		const design = name ? findDesign(context.titlesDir ?? fusionTitlesDir(), name, "graph") : null;
		const graph = withValues(design ? design.graph : parseGraph(input.graph), input.values);
		const target = fusionTarget(input.target);
		const onClip = "clip" in target;
		if (!onClip && readsPicture(graph)) throw new Error(`The graph reads ${PICTURE}, a clip's picture, so it is a clip's effect: pass target {"clip": its id}.`);
		const read = await connection.runScript("tool_get_timeline", {
			timeline: input.timeline,
			track_type: "video",
			...onClip ? {} : {
				from_frame: target.frame,
				to_frame: target.frame
			}
		}, 30);
		let where;
		let start;
		if (onClip) {
			const clip = read.video.flatMap((track) => track.items).find((item) => item.id === target.clip);
			if (!clip) throw new Error(`There is no video clip ${target.clip} on "${read.name}". get_timeline lists its clips.`);
			where = { item: clip.id };
			start = clip.start;
			checkKeys(graph, clip.end - clip.start);
		} else {
			if (target.frame < read.start_frame) throw new Error(`frame counts on the timeline, which starts at frame ${read.start_frame}.`);
			where = {
				start: target.frame,
				frames: target.duration
			};
			start = target.frame;
			checkKeys(graph, target.duration);
		}
		const placed = (await placeFusion(connection, {
			timeline: read.id,
			track_name: onClip ? void 0 : target.track
		}, [{
			graph,
			macro: GRAPH_MACRO,
			...where
		}])).placed[0];
		if (!placed.built) throw new Error(onClip ? `Resolve didn't take the graph into clip ${placed.id}'s Fusion composition.${notMade(placed)}${placed.replaced ? " Its earlier add_fusion effect is gone; the clip shows its picture as it was before that." : ""}` : `Resolve added a Text+ title at frame ${start} (id ${placed.id}) but didn't take the graph into it.${notMade(placed)} Take it off with remove_clips.`);
		const notes = [...placed.notes, ...onClip && !readsPicture(graph) ? [`The graph doesn't read ${PICTURE}, so the clip's own picture doesn't show.`] : []];
		const check = framesToCheck(graph, placed.end - placed.start).map((offset) => placed.start + offset);
		return {
			timeline: read.name,
			id: placed.id,
			...onClip ? { effect: placed.replaced ? "replaced the clip's earlier add_fusion effect" : "added" } : { track: placed.track },
			start: placed.start,
			end: placed.end,
			...design ? { design: design.name } : {},
			...notes.length ? { notes } : {},
			...notTaken([placed]),
			check: `Look with view_frames at ${check.join(", ")}: the first frame, the keyframes and the last.`
		};
	},
	async import_media(connection, input) {
		const paths = strings(input.paths);
		if (paths.length === 0) throw new Error("Pass the files to import in paths.");
		const bad = paths.filter((file) => !path.isAbsolute(file) || !fs.existsSync(file));
		if (bad.length) throw new Error(`These aren't files on this computer: ${bad.join(", ")}. Pass absolute paths.`);
		return connection.runScript("tool_import_media", input, 60);
	},
	async add_captions(connection, input, context) {
		const fixes = corrections(input.corrections);
		const from = num(input.from_frame) ?? Number.NEGATIVE_INFINITY;
		const to = num(input.to_frame) ?? Number.POSITIVE_INFINITY;
		const inRange = (at) => at >= from && at <= to;
		const name = text(input.design);
		if (!name) {
			const record = await textOfRecord(connection, {
				timeline: input.timeline,
				settings: languageSetting(text(input.language)),
				enabled: true
			}, fixes, context);
			if ("missing" in record) throw new Error(`${record.missing} Making subtitles from speech needs DaVinci Resolve Studio's AI features.`);
			return {
				timeline: record.timeline,
				subtitle_track: record.track,
				subtitles: record.kept ? "kept: they were on the timeline already, with any edits the user made" : "made from the audio by Resolve",
				...record.uncorrected ? { not_corrected: `${record.uncorrected} of the subtitles kept their old spelling: Resolve didn't take the corrections.` } : {},
				tell_user: `The captions are Resolve's own subtitles on subtitle track ${record.track}: they can edit the text there. For animated captions they can drag one of Resolve's animated subtitle styles, such as Word Highlight, from the Effects library onto the subtitle track's header. No script can do that for them.`,
				captions: record.subtitles.filter((item) => inRange(item.start)).map((item) => `${item.start}-${item.end}: ${item.text.replace(/\s*\n\s*/g, " / ")}`)
			};
		}
		const design = findDesign(context.titlesDir ?? fusionTitlesDir(), name, "caption");
		if (!context.transcribe) throw new Error("Transcription is off here, so captions in a design can't follow the words. Leave out design for Resolve's own subtitles.");
		const track = num(input.track) ?? 1;
		const read = await connection.runScript("tool_get_timeline", {
			timeline: input.timeline,
			track_type: "audio",
			track,
			from_frame: num(input.from_frame),
			to_frame: num(input.to_frame)
		}, 30);
		const frame = {
			width: Number(read.width),
			height: Number(read.height),
			fps: Number.parseFloat(String(read.frame_rate))
		};
		if (!(frame.width > 0 && frame.height > 0 && frame.fps > 0)) throw new Error("Resolve didn't say this timeline's size and frame rate.");
		const clips = (read.audio[0]?.items ?? []).filter((clip) => clip.media && read.media[clip.media]?.path && clip.enabled !== false);
		if (clips.length === 0) throw new Error(`Audio track ${track} of "${read.name}" has no clips with media there. Pass track: the audio track with the speech.`);
		const files = [...new Set(clips.map((clip) => read.media[clip.media].path))];
		const results = await context.transcribe(files, text(input.language));
		const failed = results.flatMap((result) => "error" in result ? [`${result.file}: ${result.error}`] : []);
		const timeline = {
			start_frame: read.start_frame,
			fps: frame.fps
		};
		const speech = clips.flatMap((clip) => {
			const media = read.media[clip.media];
			const result = results[files.indexOf(media.path)];
			if (!result || "error" in result) return [];
			const part = clipSpeech(clip, result.transcript.segments.flatMap((segment) => segment.words), Number.parseFloat(String(media.fps)) || frame.fps, timeline);
			return [{
				...part,
				words: part.words.map((word) => ({
					...word,
					text: correctText(word.text, fixes)
				}))
			}];
		});
		const limits = captionLimits(design, frame);
		const heardLanguage = results.flatMap((result) => "error" in result ? [] : [result.transcript.language])[0];
		const record = await textOfRecord(connection, {
			timeline: read.id,
			settings: {
				...languageSetting(text(input.language) ?? heardLanguage),
				SUBTITLE_CHARS_PER_LINE: Math.min(60, limits.chars),
				SUBTITLE_LINE_BREAK: design.lines > 1 ? "AUTO_CAPTION_LINE_DOUBLE" : "AUTO_CAPTION_LINE_SINGLE"
			}
		}, fixes, context);
		const seconds = (at) => (at - read.start_frame) / frame.fps;
		const captions = "missing" in record ? groupCaptions(speech.map((part) => ({
			...part,
			words: part.words.filter((word) => inRange(read.start_frame + word.start * frame.fps))
		})), limits) : subtitleCaptions(record.subtitles.filter((item) => inRange(item.start)).map((item) => ({
			start: seconds(item.start),
			end: seconds(item.end),
			text: correctText(item.text, fixes)
		})), speech, limits);
		if (captions.length === 0) throw new Error(`There is no speech on audio track ${track} of "${read.name}" there.${failed.length ? ` Not transcribed: ${failed.join("; ")}` : ""}`);
		const compiled = captions.map((caption) => compileCaption(design, caption, frame));
		const spans = compiled.map((caption) => [read.start_frame + caption.start, read.start_frame + caption.start + caption.frames]);
		const placed = [];
		let captionTrack;
		for (let i = 0; i < compiled.length; i += CAPTIONS_PER_SCRIPT) {
			if (context.signal?.aborted) throw new Error(`Stopped by the user after ${placed.length} of ${compiled.length} captions: ${placed.map((title) => title.id).join(", ")}.`);
			const batch = compiled.slice(i, i + CAPTIONS_PER_SCRIPT).map((caption) => ({
				graph: caption.graph,
				macro: caption.macro,
				start: read.start_frame + caption.start,
				frames: caption.frames
			}));
			const result = await placeFusion(connection, {
				timeline: read.id,
				track_name: "Captions",
				...captionTrack ? { track: captionTrack } : { spans }
			}, batch);
			captionTrack = result.track ?? void 0;
			placed.push(...result.placed);
		}
		if (!("missing" in record)) await connection.runScript("subtitles", {
			timeline: read.id,
			enabled: false
		}, 30);
		const plain = placed.filter((title) => !title.built).map((title) => title.id);
		const notes = placed.flatMap((title) => title.notes);
		const frameOf = (at) => read.start_frame + Math.round(at * frame.fps);
		return {
			timeline: read.name,
			design: design.name,
			track: captionTrack,
			ids: placed.map((title) => title.id),
			..."missing" in record ? { subtitles: `none: ${record.missing} These captions come from Linker-Edit's transcript, so there is no text to edit in Resolve.` } : {
				subtitle_track: record.track,
				subtitles: `${record.kept ? "kept, with any edits the user made" : "made from the audio by Resolve"}. They hold the captions' text and are turned off so the captions don't show twice. When the user edits them, take the caption clips off with remove_clips and call add_captions again with the same design.`,
				...record.uncorrected ? { not_corrected: `${record.uncorrected} of the subtitles kept their old spelling: Resolve didn't take the corrections. The captions have them.` } : {}
			},
			...plain.length ? { not_designed: `Resolve didn't take the design into ${plain.length} of the clips, which are plain Text+ titles: ${plain.join(", ")}. Take them off with remove_clips.` } : {},
			...notes.length ? { notes: notes.length > 5 ? [...notes.slice(0, 5), `And ${notes.length - 5} more like these.`] : notes } : {},
			...notTaken(placed),
			...failed.length ? { not_transcribed: failed } : {},
			check: "Look with view_frames at a few word times. Check names and numbers below: fix them with corrections.",
			captions: captions.map((caption) => `${frameOf(caption.start)}-${frameOf(caption.end)}: ${caption.lines.map((line) => line.map((word) => word.text).join(" ")).join(" / ")}`)
		};
	},
	async find_silences(_connection, input, context) {
		const files = strings(input.files);
		if (files.length === 0) throw new Error("Pass at least one file path in files.");
		const ffmpeg = ffmpegOf(context);
		const options = {
			minSilence: num(input.min_silence) ?? .5,
			thresholdDb: num(input.threshold_db) ?? -35,
			padding: num(input.padding) ?? .1,
			speechBand: input.speech_band === true
		};
		return Promise.all(files.map(async (file) => {
			try {
				return await findSilences(ffmpeg, existingFile(file, context.dir), options);
			} catch (error) {
				return {
					file,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}));
	},
	async view_frames(connection, input, context) {
		const root = context.framesRoot ?? path.join(os.tmpdir(), "linker-edit-frames");
		const file = text(input.file);
		if (file) {
			const seconds = numbers(input.seconds).slice(0, MAX_FRAMES);
			if (seconds.length === 0) throw new Error("Pass the moments to see in seconds.");
			const ffmpeg = ffmpegOf(context);
			const source = existingFile(file, context.dir);
			const dir = framesDir(root);
			const frames = await Promise.all(seconds.map(async (second, index) => {
				const out = path.join(dir, `frame-${index}.jpg`);
				return {
					seconds: second,
					file: out,
					ok: await mediaFrame(ffmpeg, source, second, out)
				};
			}));
			return {
				result: {
					file: source,
					frames
				},
				images: frames.filter((frame) => frame.ok).map((frame) => frame.file)
			};
		}
		const frames = numbers(input.frames).slice(0, MAX_FRAMES);
		if (frames.length === 0) throw new Error("Pass timeline frames, or a file with seconds.");
		const stills = await timelineStills(connection, context, input.timeline, frames);
		const missing = stills.frames.some((still) => !still.ok);
		return {
			result: {
				...stills,
				...missing ? { note: "Resolve exported no still for some frames: outside the timeline, or Resolve is busy." } : {}
			},
			images: stills.frames.flatMap((still) => still.file ? [still.file] : [])
		};
	},
	async reframe(connection, input, context) {
		const shape = text(input.shape) ?? "vertical";
		if (!Object.hasOwn(SHAPES, shape)) throw new Error("shape is \"vertical\" or \"square\".");
		const subjects = subjectsOf(input.clips);
		const target = await connection.runScript("reframe_prepare", {
			timeline: input.timeline,
			name: text(input.name),
			shape,
			...SHAPES[shape],
			by_hand: subjects.size > 0
		}, 60);
		const frame = {
			width: Number(target.width),
			height: Number(target.height)
		};
		const sizing = inputSizing(target.sizing);
		const named = target.in_place && subjects.size > 0 ? target.clips.filter((clip) => subjects.has(clip.source_id)) : target.clips;
		const unknown = [...subjects.keys()].filter((id) => !target.clips.some((clip) => clip.source_id === id));
		const framed = named.flatMap((clip) => {
			const source = parseResolution(clip.resolution);
			const subject = subjects.get(clip.source_id);
			return source ? [{
				clip,
				source,
				subject,
				properties: frameClip(source, frame, sizing, subject ?? MIDDLE)
			}] : [];
		});
		const keptAsIs = named.filter((clip) => !parseResolution(clip.resolution)).map((clip) => `${clip.name} (video track ${clip.track} at frame ${clip.start})`);
		const refused = framed.length ? (await connection.runScript("reframe_apply", {
			timeline: target.id,
			clips: framed.map(({ clip, properties }) => ({
				id: clip.id,
				properties
			}))
		}, 60)).refused : [];
		let smart = input.smart_reframe !== false;
		const clips = [];
		for (const { clip, source, subject, properties } of framed) {
			let placed = subject ? "subject" : "middle";
			let error;
			if (!subject && smart) {
				const outcome = await smartReframe(connection, target.id, clip.id, context);
				if (outcome === "done") placed = "smart reframe";
				else if (outcome === "unavailable") smart = false;
				else error = `Smart Reframe: ${outcome}`;
			}
			const set = placed === "smart reframe" ? {
				ZoomX: properties.ZoomX,
				ZoomY: properties.ZoomY
			} : properties;
			clips.push({
				id: clip.id,
				name: clip.name,
				start: clip.start,
				end: clip.end,
				source: `${source.width}x${source.height}`,
				properties: set,
				placed,
				...error ? { error } : {}
			});
		}
		const middles = clips.slice(0, MAX_FRAMES).map((clip) => clip.start + Math.floor((clip.end - clip.start) / 2));
		const stills = middles.length ? await timelineStills(connection, context, target.id, middles) : null;
		const soft = framed.filter(({ source }) => enlargement(source, frame) > 1).map(({ clip }) => clip.id);
		const notes = [
			clips.length > MAX_FRAMES ? `The images show the middle frame of the first ${MAX_FRAMES} clips; view_frames shows the rest.` : "The images show each clip's middle frame, in order.",
			...soft.length ? [`Enlarged past their own size, so soft: ${soft.join(", ")}.`] : [],
			...input.smart_reframe !== false && !smart ? ["This Resolve has no Smart Reframe: clips without a subject are centred."] : []
		];
		return {
			result: {
				timeline: target.name,
				id: target.id,
				...target.copied_from ? { copied_from: target.copied_from } : {},
				width: frame.width,
				height: frame.height,
				sizing,
				clips,
				frames: stills?.frames.map(({ frame, ok }) => ({
					frame,
					ok
				})) ?? [],
				...keptAsIs.length ? { kept_as_is: keptAsIs } : {},
				...unknown.length ? { unknown_clips: unknown } : {},
				...refused.length ? { refused } : {},
				note: notes.join(" ")
			},
			images: stills?.frames.flatMap((still) => still.file ? [still.file] : []) ?? []
		};
	},
	async export_timeline(connection, input, context) {
		const format = text(input.format) ?? "otio";
		const extension = EXTENSIONS[format];
		if (!extension) throw new Error(`Export formats are ${Object.keys(EXTENSIONS).join(", ")}.`);
		const dir = path.join(context.dir, "exports");
		fs.mkdirSync(dir, { recursive: true });
		const name = text(input.name);
		const result = await connection.runScript("tool_export_timeline", {
			timeline: input.timeline,
			format,
			dir: dir.replaceAll("\\", "/"),
			extension,
			...name ? { name: safeName(name) } : {}
		}, 60);
		const file = path.resolve(result.path);
		if (!fs.existsSync(file)) throw new Error("Resolve said it exported the timeline, but the file isn't there.");
		return {
			...result,
			path: file,
			relative: path.relative(context.dir, file).replaceAll("\\", "/")
		};
	},
	async import_timeline(connection, input, context) {
		const file = existingFile(text(input.path) ?? "", context.dir);
		if (!IMPORTABLE.has(path.extname(file).toLowerCase())) throw new Error("import_timeline reads .otio, .edl, .fcpxml, .xml and .aaf files.");
		return connection.runScript("tool_import_timeline", {
			...input,
			path: file
		}, 60);
	},
	async detect_scene_cuts(connection, input, context) {
		let started = null;
		try {
			started = await connection.runScript("scene_cuts_start", input, 60);
		} catch (error) {
			if (!(error instanceof ResolveError && error.kind === "timeout")) throw error;
		}
		const timeline = started?.timeline_id ?? input.timeline;
		const deadline = Date.now() + 9e5;
		let status;
		for (;;) {
			status = await connection.runScript("scene_cuts_status", { timeline }, 10);
			const job = status.status.JobStatus ?? "";
			if (!/^(Initializing|Analyzing|Processing|Running|InProgress|In Progress|Cutting)$/i.test(job) || Date.now() > deadline) break;
			if (context.signal?.aborted) throw new Error("Stopped by the user while Resolve was still detecting scene cuts.");
			await sleep(context.pollMs ?? 2e3);
		}
		return {
			timeline: status.name,
			clips_before: started?.before ?? null,
			clips_after: status.clips,
			status: status.status
		};
	},
	async render_timeline(connection, input, context) {
		const audioOnly = input.audio_only === true;
		const dir = text(input.dir) ?? path.join(context.dir, "renders");
		if (!path.isAbsolute(dir)) throw new Error("dir must be an absolute folder.");
		const loudness = loudnessTarget(input.loudness);
		const ffmpeg = loudness ? ffmpegOf(context) : null;
		const job = renderTimeline(connection, {
			timelineId: text(input.timeline) ?? null,
			dir,
			name: text(input.name),
			preset: text(input.preset),
			format: text(input.format) ?? (audioOnly ? "wav" : void 0),
			codec: text(input.codec),
			width: num(input.width),
			height: num(input.height),
			fromFrame: num(input.from_frame),
			toFrame: num(input.to_frame),
			...audioOnly ? {
				audio: true,
				video: false
			} : {}
		}, () => {}, context.pollMs ?? 1e3);
		const timer = setTimeout(job.stop, 36e5);
		if (context.signal?.aborted) job.stop();
		context.signal?.addEventListener("abort", job.stop, { once: true });
		const started = Date.now();
		const result = await job.finished.finally(() => {
			clearTimeout(timer);
			context.signal?.removeEventListener("abort", job.stop);
		});
		if (result.event === "error" && result.stopped && context.signal?.aborted) throw new Error("Render stopped by the user.");
		if (result.event !== "done") throw new Error(result.event === "error" ? result.message : "The render didn't finish.");
		const rendered = {
			file: result.file,
			timeline: result.timeline.name,
			seconds: Math.round((Date.now() - started) / 1e3)
		};
		if (!loudness || !ffmpeg) return rendered;
		try {
			return {
				...rendered,
				loudness: await normalizeLoudness(ffmpeg, result.file, loudness, context.signal)
			};
		} catch (error) {
			throw new Error(`Rendered ${result.file}, but its loudness is as Resolve made it: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
};
/** render_timeline's loudness, within what ffmpeg's loudnorm takes; null when there is none. */
function loudnessTarget(value) {
	if (value === void 0 || value === null) return null;
	const raw = typeof value === "object" ? value : {};
	const lufs = num(raw.lufs);
	const truePeak = num(raw.true_peak) ?? -1;
	if (lufs === void 0 || lufs < -70 || lufs > -5 || truePeak < -9 || truePeak > 0) throw new Error("loudness takes lufs, from -70 to -5 such as -14, and true_peak in dBTP, from -9 to 0, by default -1.");
	return {
		lufs,
		true_peak: truePeak
	};
}
new Set(Object.keys(HANDLERS));
/**
* Runs one of Linker-Edit's Resolve tools, or the handler in `own` of that name: the app's, for the tools that need its
* edit history or study. Its result is compact JSON, shortened when long.
*/
async function runResolveTool(connection, name, input, context, own = {}) {
	const tool = findResolveTool(name);
	if (!tool) throw new Error(`There is no Resolve tool called ${name}.`);
	const handler = own[name] ?? HANDLERS[name];
	const output = handler ? await handler(connection, input, context) : await connection.runScript(`tool_${name}`, input, tool.timeout ?? 30);
	const withImages = output && typeof output === "object" && "images" in output && "result" in output ? output : null;
	const json = JSON.stringify(withImages ? withImages.result : output);
	return {
		text: shortenText(json, tool.maxChars) ?? json,
		...withImages?.images.length ? { images: withImages.images } : {}
	};
}
// src/server.ts
const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"));
const dir = path.resolve(process.argv[2] ?? ".");
const LEFT_OUT = /* @__PURE__ */ new Set([
	...APP_TOOLS,
	"restore_timeline",
	"study_timeline",
	"add_captions"
]);
const TOOLS = RESOLVE_TOOLS.filter((tool) => !LEFT_OUT.has(tool.name));
const INSTRUCTIONS = `These tools edit the project open in DaVinci Resolve Studio: its timelines, clips, media pool, titles, Fusion animation, color and renders. They work in ${dir}: exports/ has the files export_timeline writes, renders/ the renders, frames/ the frames view_frames shows you, and backups/ the copy of the project made before the first change.

1. Read before you change: resolve_context, list_timelines, then get_timeline, narrowed on long timelines.
2. Check what you built with view_frames before you report back. A few frames per call: each image costs context.

Some descriptions name what comes with Linker-Edit and isn't here: its transcribe tool, its skills such as fusion-animation, its edit history, and making a timeline the main one. Resolve's own MCP tools, such as get_scripting_docs and list_luts, aren't here either.`;
const MISSING_RESOLVE = "resolve-mcp drives DaVinci Resolve through the MCP server that comes with DaVinci Resolve Studio 21.1.2 and newer, and can't find it on this computer. Install or update DaVinci Resolve Studio, then start your agent again.";
function connect() {
	if (process.env.LINKER_EDIT_FAKE_RESOLVE) return createResolveConnection({
		command: process.execPath,
		args: [path.join(import.meta.dirname, "..", "src", "fixtures", "fakeResolveMcp.mjs")]
	});
	const command = findResolveMcp();
	if (command) return createResolveConnection({ command });
	const missing = () => Promise.reject(new ResolveError("unavailable", MISSING_RESOLVE));
	return {
		command: null,
		callTool: missing,
		runScript: missing,
		close() {}
	};
}
const connection = connect();
process.on("exit", () => connection.close());
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
let backup = null;
async function backUpFirst() {
	if (backup) {
		await backup;
		return null;
	}
	backup = backupProject(connection, dir);
	try {
		return path.join(dir, await backup);
	} catch (error) {
		backup = null;
		throw error;
	}
}
const message = (error) => error instanceof Error ? error.message : String(error);
await serveMcp({
	name: "resolve",
	version,
	instructions: INSTRUCTIONS,
	tools: TOOLS.map(({ name, description, inputSchema, kind }) => ({
		name,
		description,
		inputSchema,
		annotations: {
			readOnlyHint: kind === "read",
			destructiveHint: kind === "write"
		}
	})),
	async call(name, input) {
		let backedUp = null;
		if (TOOLS.find((tool) => tool.name === name).kind === "write") try {
			backedUp = await backUpFirst();
		} catch (error) {
			return {
				text: `resolve-mcp backs the Resolve project up before the first change and couldn't, so nothing changed: ${message(error)}`,
				isError: true
			};
		}
		const note = backedUp ? `\n\nBacked up the Resolve project to ${backedUp} before this change.` : "";
		try {
			const { text, images } = await runResolveTool(connection, name, input, {
				dir,
				framesRoot: path.join(dir, "frames")
			});
			return {
				text: text + note,
				isError: false,
				images
			};
		} catch (error) {
			return {
				text: message(error) + note,
				isError: true
			};
		}
	}
});
process.exit(0);
export {};
