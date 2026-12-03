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
import type { AscotSettings, AscotSettingsChange } from "../../../common/out/types";
import * as fs from "node:fs";
import * as path from "node:path";
import { URI } from "vscode-uri";

export type { MemberInfo } from "@intersystems-community/ascot";

// When a lookup throws, ascot takes the name on trust.
class RestAtelier extends Atelier {
	private current?: ServerSpec;
	get server(): ServerSpec {
		if (!this.current) {
			throw new Error(`no server connection for ${this.root}`);
		}
		return this.current;
	}
	set server(server: ServerSpec | undefined) {
		this.current = server;
	}

	constructor(private readonly root: string) {
		super();
	}

	async query(sql: string, params: string[]): Promise<string> {
		const data = { query: sql, parameters: params };
		const resp = await makeRESTRequest("POST", 1, "/action/query", this.server, data);
		const rows = resp?.data?.result?.content;
		if (!Array.isArray(rows)) {
			throw new Error(resp?.data?.status?.summary || "the REST request failed");
		}
		return JSON.stringify(rows);
	}

	async getDoc(name: string, version: string | undefined): Promise<Doc> {
		const headers = version ? { "if-none-match": version } : undefined;
		// A 304 is "unchanged" and a 404 "absent": responses, not failures.
		const resp = await makeRESTRequest(
			"GET",
			1,
			`/doc/${name}`,
			this.server,
			undefined,
			undefined,
			undefined,
			headers,
			[304, 404],
		);
		const { content, ts } = resp?.data?.result ?? {};
		if (resp?.status === 304 || (version && ts === version)) {
			return { tag: "unchanged" };
		} else if (resp?.status === 404 && resp.data?.result) {
			// A 404 without Atelier's result is not about the document.
			return { tag: "absent" };
		} else if (Array.isArray(content)) {
			return { tag: "content", val: { text: content.join("\n"), version: ts ?? "" } };
		} else {
			throw new Error(resp?.data?.status?.summary || "the REST request failed");
		}
	}

	async docUri(name: string): Promise<string | undefined> {
		if (!this.current) {
			return undefined;
		}
		const uri: string | null = await connection.sendRequest("intersystems/uri/forDocument", name);
		return uri || undefined;
	}
}

let tracing = false;
const trace = (line: string): void => {
	if (tracing) {
		connection.console.log(`[ascot] ${line}`);
	}
};
function traced<T extends object>(target: T): T {
	return new Proxy(target, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") {
				return value;
			}
			return async (...args: unknown[]) => {
				if (!tracing) {
					return value.apply(target, args);
				}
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

/** ascot's workspace with `sync` in place of `open` and `close`. */
export type SyncedWorkspace = Omit<Workspace, "open" | "close"> & {
	/** Brings ascot's copy of a file, or of every file under a directory, up to date; the uris now stale. */
	sync(uri: string): Promise<string[]>;
};

// The class, routine and include files at or under a path on disk. A link counts as no file.
async function sourceFiles(fsPath: string): Promise<string[]> {
	const listed = await fs.promises.readdir(path.dirname(fsPath)).catch(() => []);
	// By the name its directory lists: a volume blind to case finds a renamed file under its old name too.
	if (listed.some((name) => name.normalize() === path.basename(fsPath).normalize())) {
		const stat = await fs.promises.lstat(fsPath).catch(() => undefined);
		const under = await fs.promises.readdir(fsPath, { recursive: true, withFileTypes: true }).catch(() => []);
		const files = stat?.isFile()
			? [fsPath]
			: under.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
		return files.filter((file) => /\.(cls|mac|int|inc)$/i.test(file));
	} else {
		return [];
	}
}

function synced(workspace: Workspace): SyncedWorkspace {
	const sync = async (uri: string): Promise<string[]> => {
		const text = documents.get(uri)?.getText();
		if (text !== undefined) {
			return workspace.open(uri, text);
		} else {
			const { scheme, fsPath } = URI.parse(uri);
			const files = scheme === "file" ? await sourceFiles(fsPath) : [];
			// `open` replaces a document: close only what the disk no longer has at the uri.
			const stale = files.includes(fsPath) ? [] : await workspace.close(uri);
			for (const file of files) {
				const fileUri = URI.file(file).toString();
				const text = await fs.promises.readFile(file, "utf-8").catch(() => undefined);
				// The editor's text wins, also for a file opened during the read.
				if (text !== undefined && !documents.get(fileUri)) {
					stale.push(...(await workspace.open(fileUri, text)));
				}
			}
			// Closing a directory closed the editor's documents under it too.
			for (const doc of documents.all()) {
				if (doc.uri.startsWith(`${uri}/`)) {
					stale.push(...(await workspace.open(doc.uri, doc.getText())));
				}
			}
			return stale;
		}
	};
	return new Proxy(workspace as unknown as SyncedWorkspace, {
		get: (target, prop, receiver) => (prop === "sync" ? sync : Reflect.get(target, prop, receiver)),
	});
}

async function applyFile(
	file: string | null,
	what: string,
	instead: string,
	apply: (file: string | null) => Promise<void>,
): Promise<void> {
	try {
		await apply(file);
	} catch (error) {
		if (!file) {
			throw error;
		}
		const reason = error instanceof Error ? error.message : error;
		void connection.window.showWarningMessage(`ascot cannot read the ${what} file ${file}: ${reason}. ${instead}`);
		await apply(null);
	}
}

/** One ascot workspace. */
interface Root {
	// None where ascot could not start.
	workspace: Promise<SyncedWorkspace | undefined>;
	atelier: RestAtelier;
	// The declaration file the client last named: a connection change gives the sources again.
	declarations: string | null;
}
/**
 * By root: a workspace folder's uri, or the uri of a document opened outside every folder.
 * `workspaceOfRoot` makes one per root; only `closeLone` removes one, a lone document's.
 */
const roots = new Map<string, Root>();

// Gives a workspace the settings the client resolved for its root.
async function applySettings(
	root: string,
	f: Root,
	workspace: SyncedWorkspace,
	settings: Partial<AscotSettings>,
): Promise<void> {
	// Each by itself: one that fails must not keep the next from being applied.
	const attempt = async (apply: () => Promise<void>) => {
		try {
			await apply();
		} catch (error) {
			connection.console.error(`[ascot] the settings of ${root}: ${error}`);
		}
	};
	const { style, declarations, diagnostics } = settings;
	if (style !== undefined) {
		const instead = "The folder is checked and formatted without a style.";
		await attempt(() =>
			applyFile(style, "style", instead, async (file) => {
				await workspace.setStyle(file ? (JSON.parse(await fs.promises.readFile(file, "utf-8")) as Style) : undefined);
			}),
		);
	}
	if (declarations !== undefined) {
		f.declarations = declarations;
		const instead = "The folder is checked against the declarations bundled with the extension.";
		await attempt(async () => {
			const server = await getServerSpec(root);
			f.atelier.server = server;
			await applyFile(declarations, "declaration", instead, async (file) => {
				const bytes: Env = file ? await fs.promises.readFile(file) : "latest";
				// ascot asks the sources in order: the declarations, then the server.
				await workspace.setEnv([bytes, ...(server ? [traced(f.atelier)] : [])]);
			});
		});
	}
	if (diagnostics !== undefined) {
		// Throws on a value ascot refuses.
		await attempt(() => workspace.setDiagnostics([diagnostics]).then(() => undefined));
	}
}

// One after the other, and requests wait for the last: none meets a workspace between two settings.
let applied: Promise<void> = Promise.resolve();

// `settings` is asked when its turn comes: what an earlier change set is then in the root.
function settingsChanged(root: string, settings: (f: Root) => Partial<AscotSettings>): void {
	applied = applied.then(async () => {
		const f = roots.get(root);
		const workspace = await f?.workspace;
		if (f && workspace) {
			await applySettings(root, f, workspace, settings(f));
			connection.languages.diagnostics.refresh();
			connection.languages.inlayHint.refresh();
		}
	});
}
connection.onNotification("intersystems/ascot/settingsChange", ({ root, settings }: AscotSettingsChange) => {
	settingsChanged(root, () => settings);
});
connection.onNotification("intersystems/ascot/trace", (on: boolean) => {
	tracing = on;
});

/** A root's sources are its declarations and then its server: a new server gives them again. */
export function connectionChanged(): void {
	for (const root of roots.keys()) {
		settingsChanged(root, (f) => ({ declarations: f.declarations }));
	}
}

function workspaceOfRoot(root: string): Promise<SyncedWorkspace | undefined> {
	let f = roots.get(root);
	if (!f) {
		const made: Root = {
			atelier: new RestAtelier(root),
			declarations: null,
			workspace: createWorkspace()
				.then(async (ascot) => {
					const workspace = synced(traced(ascot));
					await workspace.sync(root);
					const settings = await connection.sendRequest("intersystems/ascot/settings", root);
					await applySettings(root, made, workspace, settings);
					return workspace;
				})
				.catch((error) => {
					connection.console.error(`[ascot] unavailable for ${root}: ${error}`);
					return undefined;
				}),
		};
		f = made;
		roots.set(root, f);
	}
	return f.workspace;
}

/** The ascot workspace of a document or folder, its settings applied; none where ascot has no workspace for it. */
export async function workspaceOfDoc(uri: string): Promise<SyncedWorkspace | undefined> {
	const open = await connection.workspace.getWorkspaceFolders();
	const folder = open?.find((f) => uri === f.uri || uri.startsWith(f.uri.endsWith("/") ? f.uri : `${f.uri}/`))?.uri;
	// A diff's old side gets no workspace of its own: alone, it would miss its folder's classes.
	if (folder || (documents.get(uri) && /^(file|untitled):.*\.(cls|mac|int|inc)$/i.test(uri))) {
		const workspace = await workspaceOfRoot(folder ?? uri);
		await applied;
		// Closed during the wait: its workspace is disposed.
		return roots.has(folder ?? uri) ? workspace : undefined;
	} else {
		return undefined;
	}
}

// A lone workspace holds about 30 MB with the bundled declarations.
// Queued with the settings changes, so none meets a workspace half gone.
export async function closeLone(uri: string): Promise<boolean> {
	if (!roots.has(uri)) {
		return false;
	}
	await (applied = applied.then(async () => {
		// Reopened meanwhile.
		if (documents.get(uri)) {
			return;
		}
		const workspace = await roots.get(uri)?.workspace;
		roots.delete(uri);
		// Rejects once ascot has trapped.
		workspace?.[Symbol.dispose]().catch(() => {});
	}));
	return true;
}
