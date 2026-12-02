import {
	Atelier,
	createWorkspace,
	type Doc,
	type Env,
	type Style,
	type Workspace,
} from "@intersystems-community/ascot";
import { connection, documents } from "../utils/variables";
import { getServerSpec, makeRESTRequest } from "../utils/functions";
import { ServerSpec } from "../utils/types";
import * as fs from "node:fs";
import * as path from "node:path";
import { URI } from "vscode-uri";

export type { MemberInfo } from "@intersystems-community/ascot";

// A client at a password prompt never answers which server a folder has.
const SERVER_WAIT_MS = 5 * 1000;
const RETRY_MS = 30 * 1000;
const late = () => new Promise<"late">((resolve) => setTimeout(() => resolve("late"), SERVER_WAIT_MS));
const connectionOf = (s: ServerSpec) => `${s.username}@${s.host}:${s.port}${s.pathPrefix}/${s.namespace}`;
const silentSince = new Map<string, number>();

// When a lookup throws, ascot takes the name on trust.
class RestAtelier extends Atelier {
	current?: ServerSpec;

	#asked = 0;

	constructor(private readonly folder: string) {
		super();
	}

	// Never rejects.
	async resolve(): Promise<ServerSpec | undefined> {
		const mine = ++this.#asked;
		const spec = getServerSpec(this.folder).catch((error) => {
			connection.console.error(`[ascot] the settings of ${this.folder}: ${error}`);
			return undefined;
		});
		const first = await Promise.race([spec, late()]);
		if (first !== "late") return first;
		void spec.then((server) => (server && mine === this.#asked ? applySettings(this.folder) : undefined));
		return undefined;
	}

	private server(): ServerSpec {
		if (!this.current) throw new Error(`no server connection for ${this.folder}`);
		return this.current;
	}

	// ascot asks the server at every call that reads a check, so a silent server is left alone for RETRY_MS.
	private async answered<T>(server: ServerSpec, request: () => PromiseLike<T | null | undefined>): Promise<T> {
		const at = connectionOf(server);
		const silent = new Error("the server does not answer");
		const since = silentSince.get(at);
		if (since && Date.now() - since < RETRY_MS) throw silent;
		const sent = Date.now();
		const answer = Promise.resolve(request()).then(
			(resp) => resp ?? undefined,
			() => undefined,
		);
		// Only an answer within SERVER_WAIT_MS shows the server is back.
		if (since) {
			void answer.then((resp) => {
				if (resp === undefined || Date.now() - sent >= SERVER_WAIT_MS) return;
				silentSince.delete(at);
				connection.languages.diagnostics.refresh();
				connection.languages.inlayHint.refresh();
			});
		}
		const first = since ? undefined : await Promise.race([answer, late()]);
		if (first !== undefined && first !== "late") return first;
		silentSince.set(at, Date.now());
		throw silent;
	}

	async query(sql: string, params: string[]): Promise<string> {
		const server = this.server();
		const resp = await this.answered(server, () =>
			makeRESTRequest("POST", 1, "/action/query", server, { query: sql, parameters: params }),
		);
		const rows = resp.data?.result?.content;
		if (!Array.isArray(rows)) throw new Error(resp.data?.status?.summary || "the REST request failed");
		return JSON.stringify(rows);
	}

	async getDoc(name: string, version: string | undefined): Promise<Doc> {
		const server = this.server();
		// Headers even without a version: without them the client fails a 404 when it retries with the credentials.
		const headers: Record<string, string> = version ? { "if-none-match": version } : {};
		const resp = await this.answered(server, () =>
			makeRESTRequest("GET", 1, `/doc/${name}`, server, undefined, undefined, undefined, headers),
		);
		const { content, ts } = resp.data?.result ?? {};
		if (resp.status === 304 || (version && ts === version)) {
			return { tag: "unchanged" };
		} else if (resp.status === 404 && resp.data?.result) {
			// A 404 without Atelier's result is not about the document.
			return { tag: "absent" };
		} else if (Array.isArray(content)) {
			return { tag: "content", val: { text: content.join("\n"), version: ts ?? "" } };
		} else {
			throw new Error(resp.data?.status?.summary || "the REST request failed");
		}
	}

	use(server: ServerSpec | undefined): void {
		this.current = server;
		if (server) silentSince.delete(connectionOf(server));
	}

	async docUri(name: string): Promise<string | undefined> {
		if (!this.current) return undefined;
		const uri: string | null = await connection.sendRequest("intersystems/uri/forDocument", name);
		return uri || undefined;
	}
}

let tracing = false;
const trace = (line: string): void => {
	if (tracing) connection.console.log(`[ascot] ${line}`);
};
function traced<T extends object>(target: T): T {
	return new Proxy(target, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") return value;
			return async (...args: unknown[]) => {
				if (!tracing) return value.apply(target, args);
				// Megabytes of declaration bytes turned to JSON cost a gigabyte.
				const shown = JSON.stringify(args, (_, v) =>
					Array.isArray(v) ? v.map((x) => (x instanceof Uint8Array ? `${x.byteLength} bytes` : x)) : v,
				);
				const call = `${String(prop)} ${shown?.slice(0, 200)}`;
				try {
					const result = await value.apply(target, args);
					trace(`${call} => ${JSON.stringify(result)?.slice(0, 200)}`);
					return result;
				} catch (error) {
					trace(`${call} threw ${JSON.stringify(String(error)).slice(0, 200)}`);
					throw error;
				}
			};
		},
	});
}

async function settingFile(folder: string, setting: "style" | "declarations"): Promise<string | undefined> {
	const section = `intersystems.language-server.ascot.${setting}`;
	const file: unknown = await connection.workspace.getConfiguration({ scopeUri: folder, section });
	const uri = URI.parse(folder);
	if (uri.scheme !== "file" || typeof file !== "string" || !file) return undefined;
	const stat = await fs.promises.stat(uri.fsPath).catch(() => undefined);
	return stat?.isDirectory() ? path.resolve(uri.fsPath, file) : undefined;
}

const warned = new Set<string>();
async function applyFile(
	file: string | undefined,
	what: string,
	instead: string,
	apply: (file?: string) => Promise<void>,
): Promise<void> {
	try {
		await apply(file);
		if (file) warned.delete(what + file);
	} catch (error) {
		if (!file) throw error;
		if (!warned.has(what + file)) {
			warned.add(what + file);
			const reason = error instanceof Error ? error.message : error;
			void connection.window.showWarningMessage(`ascot cannot read the ${what} file ${file}: ${reason}. ${instead}`);
		}
		await apply();
	}
}

interface Folder {
	// None where ascot could not start.
	workspace: Promise<Workspace | undefined>;
	atelier: RestAtelier;
	// What the folder last applied, to skip an unchanged one.
	env?: string;
}
const folders = new Map<string, Folder>();
let initialized = false;

// Runs must not overlap: each compares with what the last one recorded.
let applied: Promise<void> = Promise.resolve();

// Configuration can only be read once the client is initialized.
export function refreshSettings(): Promise<void> {
	initialized = true;
	applied = applied.then(async () => {
		const setting = connection.workspace.getConfiguration("intersystems.language-server.trace.ascot");
		tracing = (await setting.catch(() => undefined)) === "on";
	});
	for (const folder of folders.keys()) void applySettings(folder);
	return applied;
}

function applySettings(folder: string): Promise<void> {
	// Asked before the queue, so the folders at one password prompt wait together.
	const asked = folders.get(folder)?.atelier.resolve();
	return (applied = applied.then(async () => {
		const f = folders.get(folder);
		const workspace = await f?.workspace;
		if (!f || !workspace) return;
		try {
			const styleFile = await settingFile(folder, "style");
			// ascot indents the lines a fix adds by this where the style has no `indent.unit`.
			const unit = styleFile && connection.sendRequest("intersystems/editor/indentUnit", folder).catch(() => null);
			const indentUnit = (unit && (await Promise.race([unit, late().then(() => null)]))) || undefined;
			await applyFile(styleFile, "style", "The folder is checked and formatted without a style.", async (file) => {
				const style = file ? (JSON.parse(await fs.promises.readFile(file, "utf-8")) as Style) : undefined;
				const stale = await workspace.setStyle(style, indentUnit);
				// The first run sets the style before the sources.
				if (stale.length && f.env !== undefined) connection.languages.diagnostics.refresh();
			});

			// ascot asks the sources in order: the declarations, then the server.
			const server = await asked;
			const declarationsFile = await settingFile(folder, "declarations");
			f.atelier.use(server);
			const at = server && connectionOf(server);
			const bundled = "The folder is checked against the declarations bundled with the extension.";
			await applyFile(declarationsFile, "declaration", bundled, async (file) => {
				const key = [file, at].join("\n");
				if (f.env === key) return;
				// Requests wait for the first sources, so those stale nothing.
				const first = f.env === undefined;
				const declarations: Env = file ? await fs.promises.readFile(file) : "latest";
				await workspace.setEnv([declarations, ...(server ? [traced(f.atelier)] : [])]);
				f.env = key;
				if (first) return;
				connection.languages.diagnostics.refresh();
				connection.languages.inlayHint.refresh();
			});

			const filter: unknown = await connection.workspace.getConfiguration({
				scopeUri: folder,
				section: "intersystems.language-server.ascot.diagnostics",
			});
			// Throws on a value ascot refuses.
			await workspace.setDiagnostics([typeof filter === "string" ? filter : ""]);
		} catch (error) {
			connection.console.error(`[ascot] the settings of ${folder}: ${error}`);
		}
	}));
}

function workspaceOfFolder(folder: string): Promise<Workspace | undefined> {
	let f = folders.get(folder);
	if (!f) {
		const workspace = createWorkspace().then(traced, (error) => {
			connection.console.error(`[ascot] unavailable for ${folder}: ${error}`);
			return undefined;
		});
		f = { workspace, atelier: new RestAtelier(folder) };
		folders.set(folder, f);
		if (initialized) void applySettings(folder);
	}
	return f.workspace;
}

// Requests wait for the startup scan: it discards the stale lists `open` returns.
let scanned = Promise.resolve();
export function setStartupScan(scan: Promise<void>): void {
	scanned = scan;
}

/** The ascot workspace of a document or folder, its settings applied; none where ascot has no workspace for it. */
export async function workspaceOfDoc(uri: string): Promise<Workspace | undefined> {
	await scanned;
	const open = await connection.workspace.getWorkspaceFolders();
	const folder = open?.find((f) => uri === f.uri || uri.startsWith(f.uri.endsWith("/") ? f.uri : `${f.uri}/`))?.uri;
	// Outside the folders, an open class, routine or include file is a workspace of its own.
	// A diff's old side is not: alone, it would miss its folder's classes.
	if (folder || (documents.get(uri) && /^(file|untitled):.*\.(cls|mac|int|inc)$/i.test(uri))) {
		const workspace = await workspaceOfFolder(folder ?? uri);
		await applied;
		return workspace;
	} else {
		return undefined;
	}
}

// A lone workspace holds about 30 MB with the bundled declarations.
// Queued with the settings runs, so none meets a workspace half gone.
export async function closeLone(uri: string): Promise<boolean> {
	if (!folders.has(uri)) return false;
	await (applied = applied.then(async () => {
		// Reopened meanwhile.
		if (documents.get(uri)) return;
		const workspace = await folders.get(uri)?.workspace;
		folders.delete(uri);
		held.delete(uri);
		// Rejects once ascot has trapped.
		workspace?.[Symbol.dispose]().catch(() => {});
	}));
	return true;
}

const held = new Set<string>();
export const heldUnder = (uri: string) =>
	held.has(uri) ? [uri] : [...held].filter((doc) => doc.startsWith(uri + "/"));

// The startup scan passes the folder: a document's own lookup of it waits for that scan.
export async function openDoc(uri: string, text: string, folder?: string): Promise<string[]> {
	held.add(uri);
	try {
		const workspace = await (folder ? workspaceOfFolder(folder) : workspaceOfDoc(uri));
		return (await workspace?.open(uri, text)) ?? [];
	} catch (error) {
		console.log(error);
		return [];
	}
}

export async function closeDoc(uri: string): Promise<string[]> {
	held.delete(uri);
	try {
		const workspace = await workspaceOfDoc(uri);
		return (await workspace?.close(uri)) ?? [];
	} catch (error) {
		console.log(error);
		return [];
	}
}
