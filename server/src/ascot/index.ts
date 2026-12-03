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

/** The text of every class, routine and include file at or under a uri: the disk's, and the editor's where it has one open. */
async function sourceTexts(uri: string): Promise<Map<string, string>> {
	const { scheme, fsPath } = URI.parse(uri);
	const texts = new Map<string, string>();
	for (const file of scheme === "file" ? await sourceFiles(fsPath) : []) {
		const text = await fs.promises.readFile(file, "utf-8").catch(() => undefined);
		if (text !== undefined) {
			texts.set(URI.file(file).toString(), text);
		}
	}
	// After the reads: the editor's text wins, also for a file opened meanwhile.
	for (const doc of documents.all()) {
		if (doc.uri === uri || doc.uri.startsWith(`${uri}/`)) {
			texts.set(doc.uri, doc.getText());
		}
	}
	return texts;
}

/** The workspace folder that is, or holds, a uri. */
async function folderOf(uri: string): Promise<string | undefined> {
	const folders = (await connection.workspace.getWorkspaceFolders()) ?? [];
	const holds = (folder: string) => uri === folder || uri.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
	return folders.find((folder) => holds(folder.uri))?.uri;
}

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
			void connection.window.showWarningMessage(`ascot cannot use the style file ${style}: ${error}`);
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
			void connection.window.showWarningMessage(`ascot cannot use ${file}: ${error}`);
			await workspace.setEnv(["latest", ...atelier]);
		}
	}
	if (diagnostics !== undefined) {
		try {
			await workspace.setDiagnostics([diagnostics]);
		} catch (error) {
			connection.console.error(`[ascot] the diagnostics filter of ${rootUri}: ${error}`);
		}
	}
}

// One settings change after the other.
let applied: Promise<void> = Promise.resolve();

connection.onNotification("intersystems/ascot/settingsChange", ({ rootUri, settings }: AscotSettingsChange) => {
	applied = applied.then(async () => {
		const workspace = await workspaceOf(rootUri);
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

/**
 * The ascot workspace of a document or folder, loaded and with its settings; none where ascot has no workspace for it.
 * There is one per root: a workspace folder, or a document outside every folder that the editor has open.
 * It is made when first asked for; `sync` forgets one whose document closed or whose folder left the window.
 * None also where ascot could not start.
 */
export const workspaceOf = (() => {
	const roots = new Map<string, Promise<SyncedWorkspace | undefined>>();
	return async (uri: string): Promise<SyncedWorkspace | undefined> => {
		const folder = await folderOf(uri);
		// A document outside every folder is its own root.
		const root = folder ?? uri;
		let workspace = roots.get(root);
		if (!workspace && (folder || (documents.get(uri) && /^(file|untitled):.*\.(cls|mac|int|inc)$/i.test(uri)))) {
			workspace = (async () => {
				try {
					const ascot = traced(await createWorkspace());
					const sync = async (uri: string): Promise<string[]> => {
						const text = documents.get(uri)?.getText();
						if (text !== undefined) {
							return ascot.open(uri, text);
						} else if (uri === root && (await folderOf(root)) !== root) {
							// The root is gone: its document was closed, or its folder left the window.
							// ascot's package lets go of a workspace once its checks are done; then it is collected.
							roots.delete(root);
							return [];
						} else {
							const texts = await sourceTexts(uri);
							// `open` replaces a document: close only where nothing is at the uri itself any more.
							const stale = texts.has(uri) ? [] : await ascot.close(uri);
							for (const [source, text] of texts) {
								stale.push(...(await ascot.open(source, text)));
							}
							return stale;
						}
					};
					const workspace = new Proxy(ascot as unknown as SyncedWorkspace, {
						get: (target, prop, receiver) => (prop === "sync" ? sync : Reflect.get(target, prop, receiver)),
					});
					await applySettings(root, workspace, await connection.sendRequest("intersystems/ascot/settings", root));
					await sync(root);
					return workspace;
				} catch (error) {
					connection.console.error(`[ascot] unavailable for ${root}: ${error}`);
					return undefined;
				}
			})();
			roots.set(root, workspace);
		}
		return workspace;
	};
})();
