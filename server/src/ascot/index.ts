import {
	Atelier,
	createWorkspace,
	type ClassInfo,
	type Doc,
	type Env,
	type InlayHint,
	type Location,
	type LocationLink,
	type MemberInfo,
	type Position,
	type Range,
	type Style,
	type Workspace,
} from "@intersystems-community/ascot";
import { CodeAction, Diagnostic, SymbolInformation, TextEdit } from "vscode-languageserver";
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
		const headers = version ? { "if-none-match": version } : undefined;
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
// Megabytes of declaration bytes turned to JSON cost a gigabyte.
const brief = (_: string, v: unknown) =>
	Array.isArray(v) ? v.map((x) => (x instanceof Uint8Array ? `${x.byteLength} bytes` : x)) : v;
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
				const call = `${String(prop)} ${JSON.stringify(args, brief)?.slice(0, 200)}`;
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

// Requests wait for the startup scan: it discards the stale lists `open` returns.
let scanned = Promise.resolve();

export function setStartupScan(scan: Promise<void>): void {
	scanned = scan;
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
function warn(file: string, what: string, error: unknown, instead: string): void {
	if (warned.has(what + file)) return;
	warned.add(what + file);
	const reason = error instanceof Error ? error.message : error;
	void connection.window.showWarningMessage(`ascot cannot read the ${what} file ${file}: ${reason}. ${instead}`);
}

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
		warn(file, what, error, instead);
		await apply();
	}
}

// ascot asks the sources in order: the declarations, then the server.
async function applyEnv(folder: string, f: Folder, server: ServerSpec | undefined): Promise<void> {
	const file = await settingFile(folder, "declarations");
	f.atelier.use(server);
	const at = server && connectionOf(server);
	const bundled = "The folder is checked against the declarations bundled with the extension.";
	await applyFile(file, "declaration", bundled, async (file) => {
		const key = [file, at].join("\n");
		if (f.env === key) return;
		// Requests wait for the first sources, so those stale nothing.
		const first = f.env === undefined;
		const declarations: Env = file ? await fs.promises.readFile(file) : "latest";
		await (await f.workspace).setEnv([declarations, ...(server ? [traced(f.atelier)] : [])]);
		f.env = key;
		if (first) return;
		connection.languages.diagnostics.refresh();
		connection.languages.inlayHint.refresh();
	});
}

interface Folder {
	workspace: Promise<Workspace>;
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
	const server = folders.get(folder)?.atelier.resolve();
	return (applied = applied.then(async () => {
		const f = folders.get(folder);
		if (!f) return;
		try {
			await applyStyle(folder, f);
			await applyEnv(folder, f, await server);
			await applyDiagnostics(folder, f);
		} catch (error) {
			if (!(error instanceof Unavailable)) connection.console.error(`[ascot] the settings of ${folder}: ${error}`);
		}
	}));
}

async function applyDiagnostics(folder: string, f: Folder): Promise<void> {
	const setting: unknown = await connection.workspace.getConfiguration({
		scopeUri: folder,
		section: "intersystems.language-server.ascot.diagnostics",
	});
	// Throws on a value ascot refuses.
	await (await f.workspace).setDiagnostics([typeof setting === "string" ? setting : ""]);
}

async function applyStyle(folder: string, f: Folder): Promise<void> {
	const file = await settingFile(folder, "style");
	const workspace = await f.workspace;
	// ascot indents the lines a fix adds by this where the style has no `indent.unit`.
	const asked = file && connection.sendRequest("intersystems/editor/indentUnit", folder).catch(() => null);
	const unit = (asked && (await Promise.race([asked, late().then(() => null)]))) || undefined;
	await applyFile(file, "style", "The folder is checked and formatted without a style.", async (file) => {
		const style = file ? (JSON.parse(await fs.promises.readFile(file, "utf-8")) as Style) : undefined;
		const stale = await workspace.setStyle(style, unit);
		// The first run sets the style before the sources.
		if (stale.length && f.env !== undefined) connection.languages.diagnostics.refresh();
	});
}

class Unavailable extends Error {}

function workspaceOfFolder(folder: string): Promise<Workspace> {
	let f = folders.get(folder);
	if (!f) {
		const workspace = createWorkspace().then(
			(w) => traced(w),
			(error) => {
				connection.console.error(`[ascot] unavailable for ${folder}: ${error}`);
				throw new Unavailable(String(error));
			},
		);
		// An unhandled rejection ends the server.
		workspace.catch(() => {});
		f = { workspace, atelier: new RestAtelier(folder) };
		folders.set(folder, f);
		if (initialized) void applySettings(folder);
	}
	return f.workspace;
}

async function folderOf(uri: string): Promise<string | undefined> {
	const folders = await connection.workspace.getWorkspaceFolders();
	const within = (f: string) => uri === f || uri.startsWith(f.endsWith("/") ? f : `${f}/`);
	return folders?.find((f) => within(f.uri))?.uri;
}

// A diff's old side is left out: alone, it would miss its folder's classes.
const LONE = /^(file|untitled):.*\.(cls|mac|int|inc)$/i;

async function workspaceOfDoc(uri: string): Promise<Workspace> {
	await scanned;
	const folder = await folderOf(uri);
	if (!folder && !(documents.get(uri) && LONE.test(uri))) throw new Unavailable();
	const workspace = await workspaceOfFolder(folder ?? uri);
	await applied;
	return workspace;
}

// A lone workspace holds about 30 MB with the bundled declarations.
// Queued with the settings runs, so none meets a workspace half gone.
export async function closeLone(uri: string): Promise<boolean> {
	if (!folders.has(uri)) return false;
	await (applied = applied.then(async () => {
		// Reopened meanwhile.
		if (documents.get(uri)) return;
		const workspace = await folders.get(uri)?.workspace.catch(() => undefined);
		folders.delete(uri);
		held.delete(uri);
		// Rejects once ascot has trapped.
		workspace?.[Symbol.dispose]().catch(() => {});
	}));
	return true;
}

// The startup scan passes the folder: a document's own lookup of it waits for that scan.
export async function openDoc(uri: string, text: string, folder?: string): Promise<string[]> {
	held.add(uri);
	try {
		const workspace = await (folder ? workspaceOfFolder(folder) : workspaceOfDoc(uri));
		return await workspace.open(uri, text);
	} catch (error) {
		if (!(error instanceof Unavailable)) console.log(error);
		return [];
	}
}

async function withWorkspace<T>(uri: string, empty: T, fn: (workspace: Workspace) => Promise<T>): Promise<T> {
	try {
		return await fn(await workspaceOfDoc(uri));
	} catch (error) {
		if (!(error instanceof Unavailable)) console.log(error);
		return empty;
	}
}

export const closeDoc = (uri: string) => {
	held.delete(uri);
	return withWorkspace(uri, [] as string[], (w) => w.close(uri));
};

const held = new Set<string>();
export const heldUnder = (uri: string) =>
	held.has(uri) ? [uri] : [...held].filter((doc) => doc.startsWith(uri + "/"));

export const inlayHint = (uri: string, range: Range) =>
	withWorkspace(uri, [] as InlayHint[], (w) => w.inlayHint(uri, range));

// `undefined` where the folder has no style: the extension then formats.
export async function format(uri: string): Promise<TextEdit[] | undefined> {
	const folder = await folderOf(uri);
	if (!folder || !(await settingFile(folder, "style"))) return undefined;
	return withWorkspace<TextEdit[] | undefined>(uri, [], (w) => w.format(uri));
}

export const getDefinition = (uri: string, position: Position) =>
	withWorkspace<LocationLink | undefined>(uri, undefined, (w) => w.definition(uri, position));

export const getReferences = (uri: string, position: Position, includeDeclaration: boolean) =>
	withWorkspace(uri, [] as Location[], (w) => w.references(uri, position, includeDeclaration));

export const getHover = (uri: string, position: Position) =>
	withWorkspace<string | undefined>(uri, undefined, (w) => w.hover(uri, position));

const SOURCE = "Ascot via InterSystems Language Server";
const own = <T>(d: T) => ({ ...d, source: SOURCE });

export const getDiagnostics = (uri: string) =>
	withWorkspace(uri, [] as Diagnostic[], async (w) => (await w.diagnostics(uri)).map(own));

// VS Code asks at each cursor move, with no diagnostics.
export async function quickFixes(uri: string, range: Range, diagnostics: Diagnostic[]): Promise<CodeAction[]> {
	if (!diagnostics.some((d) => d.source === SOURCE)) return [];
	return withWorkspace(uri, [] as CodeAction[], async (w) =>
		(await w.codeActions(uri, range)).map((a) => ({ ...a, diagnostics: a.diagnostics.map(own) })),
	);
}

export const getWorkspaceSymbol = (folder: string, query: string) =>
	withWorkspace(folder, [] as SymbolInformation[], (w) => w.workspaceSymbol(query));

export async function* getClasses(uri: string, prefix = ""): AsyncGenerator<[string, ClassInfo]> {
	yield* await withWorkspace(uri, [] as [string, ClassInfo][], (w) => w.queryCls(prefix));
}

export const getClass = (uri: string, name: string) =>
	withWorkspace<ClassInfo | undefined>(
		uri,
		undefined,
		async (w) => (await w.queryCls(name)).find(([, c]) => c.name === name)?.[1],
	);

export const getClassMembers = (uri: string, cls: string, query = "") =>
	withWorkspace(uri, [] as MemberInfo[], (w) => w.queryMem(cls, query));
