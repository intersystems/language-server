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
class AtelierViaLS extends Atelier {
	constructor(private readonly server: ServerSpec) {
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
		const resp = await makeRESTRequest("GET", 1, `/doc/${name}`, this.server, undefined, undefined, undefined, headers);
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

/**
 * Every ascot workspace by the uri of its root: a workspace folder, or a document opened outside every folder.
 * `workspaceOfDoc` makes one per root; `collectRoots` removes a document's once the editor closed it.
 * None where ascot could not start.
 */
const roots = new Map<string, Promise<SyncedWorkspace | undefined>>();

const why = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Gives a workspace the settings the client resolved for its root. A file that cannot be used counts as none named.
async function applySettings(
	rootUri: string,
	workspace: SyncedWorkspace,
	{ style, declarations, diagnostics }: Partial<AscotSettings>,
): Promise<void> {
	if (style !== undefined) {
		try {
			await workspace.setStyle(style ? (JSON.parse(await fs.promises.readFile(style, "utf-8")) as Style) : undefined);
		} catch (error) {
			void connection.window.showWarningMessage(`ascot cannot use the style file ${style}: ${why(error)}`);
			await workspace.setStyle(undefined);
		}
	}
	if (declarations !== undefined) {
		const server = await getServerSpec(rootUri);
		// ascot asks the sources in order: the declarations, then the server.
		const atelier = server ? [traced(new AtelierViaLS(server))] : [];
		try {
			const bytes: Env = declarations ? await fs.promises.readFile(declarations) : "latest";
			await workspace.setEnv([bytes, ...atelier]);
		} catch (error) {
			const file = `the declaration file ${declarations}`;
			void connection.window.showWarningMessage(`ascot cannot use ${file}: ${why(error)}`);
			await workspace.setEnv(["latest", ...atelier]);
		}
	}
	if (diagnostics !== undefined) {
		try {
			await workspace.setDiagnostics([diagnostics]);
		} catch (error) {
			connection.console.error(`[ascot] the diagnostics filter of ${rootUri}: ${why(error)}`);
		}
	}
}

// One after the other, and requests wait for the last: none meets a workspace between two settings.
let applied: Promise<void> = Promise.resolve();

connection.onNotification("intersystems/ascot/settingsChange", ({ rootUri, settings }: AscotSettingsChange) => {
	applied = applied.then(async () => {
		const workspace = await roots.get(rootUri);
		if (workspace) {
			await applySettings(rootUri, workspace, settings);
			connection.languages.diagnostics.refresh();
			connection.languages.inlayHint.refresh();
		}
	});
});
connection.onNotification("intersystems/ascot/trace", (on: boolean) => {
	tracing = on;
});

/** The ascot workspace of a document or folder, its settings applied; none where ascot has no workspace for it. */
export async function workspaceOfDoc(uri: string): Promise<SyncedWorkspace | undefined> {
	const open = await connection.workspace.getWorkspaceFolders();
	const folder = open?.find((f) => uri === f.uri || uri.startsWith(f.uri.endsWith("/") ? f.uri : `${f.uri}/`))?.uri;
	// A diff's old side gets no workspace of its own: alone, it would miss its folder's classes.
	if (folder || (documents.get(uri) && /^(file|untitled):.*\.(cls|mac|int|inc)$/i.test(uri))) {
		const rootUri = folder ?? uri;
		let workspace = roots.get(rootUri);
		if (!workspace) {
			workspace = createWorkspace()
				.then(async (ascot) => {
					const workspace = synced(traced(ascot));
					await workspace.sync(rootUri);
					await applySettings(rootUri, workspace, await connection.sendRequest("intersystems/ascot/settings", rootUri));
					return workspace;
				})
				.catch((error) => {
					connection.console.error(`[ascot] unavailable for ${rootUri}: ${error}`);
					return undefined;
				});
			roots.set(rootUri, workspace);
		}
		const ready = await workspace;
		await applied;
		// Closed during the wait: its workspace is disposed.
		return roots.has(rootUri) ? ready : undefined;
	} else {
		return undefined;
	}
}

/** Disposes the workspaces of documents outside every folder that the editor no longer has open: each holds about 30 MB. */
export function collectRoots(): Promise<void> {
	// In the settings queue: a settings change must not meet a workspace half gone.
	return (applied = applied.then(async () => {
		const folders = (await connection.workspace.getWorkspaceFolders()) ?? [];
		for (const [rootUri, workspace] of roots) {
			if (!documents.get(rootUri) && !folders.some((folder) => folder.uri === rootUri)) {
				roots.delete(rootUri);
				// Rejects once ascot has trapped.
				(await workspace)?.[Symbol.dispose]().catch(() => {});
			}
		}
	}));
}
