import {
	Atelier,
	createWorkspace,
	type Doc,
	type Env,
	type Style,
	type Workspace,
} from "@intersystems-community/ascot";
import { connection, documents } from "../utils/variables";
import { getServerSpec, makeRESTRequest, sequential } from "../utils/functions";
import { ServerSpec } from "../utils/types";
import type { AscotSettingsChange } from "../../../common/out/types";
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
		const resp = await makeRESTRequest(
			"GET",
			1,
			`/doc/${name}`,
			this.server,
			undefined,
			undefined,
			undefined,
			version ? { "if-none-match": version } : undefined,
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
		const uri: string | null = await connection.sendRequest("intersystems/uri/forDocument", name);
		return uri || undefined;
	}
}

// One flag for the window: tracing is a per-window setting, not one per workspace.
let tracing = false;
function traced<T extends object>(target: T): T {
	const trace = (line: string): void => {
		if (tracing) {
			connection.console.log(`[ascot] ${line}`);
		}
	};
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

/** ascot's workspace adapted to the language server */
export type WorkspaceViaLS = Omit<Workspace, "open" | "close" | "setStyle" | "setEnv" | "setDiagnostics"> & {
	/** Brings a document or folder up to date; replaces `open` and `close`. */
	sync(uri: string): Promise<string[]>;
	/** `fileName` is the value of `intersystems.language-server.ascot.style`. */
	setStyle(fileName: string): Promise<void>;
	/** `fileName` is the value of `intersystems.language-server.ascot.declarations`. */
	setEnv(fileName: string): Promise<void>;
	/** `filter` is the value of `intersystems.language-server.ascot.diagnostics`. */
	setDiagnostics(filter: string): Promise<void>;
};

// The paths of the class, routine and include files at or under a path on disk. A link counts as no file.
async function sourcePaths(fsPath: string): Promise<string[]> {
	const listed = await fs.promises.readdir(path.dirname(fsPath)).catch(() => []);
	// By the name its directory lists: a volume blind to case finds a renamed file under its old name too.
	if (listed.some((name) => name.normalize() === path.basename(fsPath).normalize())) {
		const stat = await fs.promises.lstat(fsPath).catch(() => undefined);
		const under = await fs.promises.readdir(fsPath, { recursive: true, withFileTypes: true }).catch(() => []);
		const filePaths = stat?.isFile()
			? [fsPath]
			: under.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
		return filePaths.filter((filePath) => /\.(cls|mac|int|inc)$/i.test(filePath));
	} else {
		return [];
	}
}

/** By uri, the text of every class, routine and include file at or under a uri: the disk's, and the editor's where it has one open. */
async function sourceTexts(uri: string): Promise<Map<string, string>> {
	const { scheme, fsPath } = URI.parse(uri);
	const texts = new Map<string, string>();
	for (const sourcePath of scheme === "file" ? await sourcePaths(fsPath) : []) {
		const text = await fs.promises.readFile(sourcePath, "utf-8").catch(() => undefined);
		if (text !== undefined) {
			texts.set(URI.file(sourcePath).toString(), text);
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

/** The uri of the workspace folder that is, or holds, a uri. */
async function folderUriOf(uri: string): Promise<string | undefined> {
	const folders = (await connection.workspace.getWorkspaceFolders()) ?? [];
	const holds = (folderUri: string) =>
		uri === folderUri || uri.startsWith(folderUri.endsWith("/") ? folderUri : `${folderUri}/`);
	return folders.find((folder) => holds(folder.uri))?.uri;
}

/**
 * Makes ascot's workspace for a root, adapted, with the root's settings and its files; none if ascot cannot start.
 * The methods here shadow ascot's, the rest are ascot's own.
 * `folderPath` is the root's path on disk where the root is a folder there: a file setting names a file in it.
 * `removeRoot` takes the root out of `workspaceOf`'s table.
 */
async function createWorkspaceViaLS(
	rootUri: string,
	folderPath: string | undefined,
	removeRoot: () => void,
): Promise<WorkspaceViaLS | undefined> {
	try {
		const ascot = traced(await createWorkspace());
		const filePathOf = (fileName: string) => (folderPath && fileName ? path.resolve(folderPath, fileName) : undefined);
		const workspace: WorkspaceViaLS = Object.assign(Object.create(ascot), {
			open: undefined,
			close: undefined,
			async sync(uri: string): Promise<string[]> {
				const text = documents.get(uri)?.getText();
				if (text !== undefined) {
					return ascot.open(uri, text);
				} else if (uri === rootUri && (await folderUriOf(rootUri)) !== rootUri) {
					// The root is gone: its document was closed, or its folder left the window.
					// ascot's package lets go of a workspace once its checks are done; then it is collected.
					removeRoot();
					return [];
				} else {
					const texts = await sourceTexts(uri);
					// `open` replaces a document: close only where nothing is at the uri itself any more.
					const stale = texts.has(uri) ? [] : await ascot.close(uri);
					for (const [sourceUri, text] of texts) {
						stale.push(...(await ascot.open(sourceUri, text)));
					}
					return stale;
				}
			},
			async setStyle(fileName: string): Promise<void> {
				const filePath = filePathOf(fileName);
				try {
					await ascot.setStyle(
						filePath ? (JSON.parse(await fs.promises.readFile(filePath, "utf-8")) as Style) : undefined,
					);
				} catch (error) {
					void connection.window.showWarningMessage(`ascot cannot use the style file ${filePath}: ${error}`);
					await ascot.setStyle(undefined);
				}
			},
			async setEnv(fileName: string): Promise<void> {
				const filePath = filePathOf(fileName);
				const server = await getServerSpec(rootUri);
				// ascot asks the sources in order: the declarations, then the server.
				const atelier = server ? [traced(new AtelierViaLS(server))] : [];
				try {
					const declarations: Env = filePath ? await fs.promises.readFile(filePath) : "latest";
					await ascot.setEnv([declarations, ...atelier]);
				} catch (error) {
					void connection.window.showWarningMessage(`ascot cannot use the declaration file ${filePath}: ${error}`);
					await ascot.setEnv(["latest", ...atelier]);
				}
			},
			async setDiagnostics(filter: string): Promise<void> {
				try {
					await ascot.setDiagnostics([filter]);
				} catch (error) {
					connection.console.error(`[ascot] the diagnostics filter of ${rootUri}: ${error}`);
				}
			},
		} satisfies Pick<WorkspaceViaLS, "sync" | "setStyle" | "setEnv" | "setDiagnostics"> & {
			open: undefined;
			close: undefined;
		});
		// settings.json may hold any JSON value where a text is expected.
		const section = "intersystems.language-server.ascot";
		const settings: Record<string, unknown> =
			(await connection.workspace.getConfiguration({ scopeUri: rootUri, section })) ?? {};
		const asText = (value: unknown) => (typeof value === "string" ? value : "");
		await workspace.setStyle(asText(settings.style));
		await workspace.setEnv(asText(settings.declarations));
		await workspace.setDiagnostics(asText(settings.diagnostics));
		await workspace.sync(rootUri);
		return workspace;
	} catch (error) {
		connection.console.error(`[ascot] unavailable for ${rootUri}: ${error}`);
		return undefined;
	}
}

/**
 * The ascot workspace of a document or folder; none where ascot has no workspace for it.
 * There is one per root: a workspace folder, or a document outside every folder that the editor has open.
 * It is made when first asked for; `sync` removes one whose document closed or whose folder left the window.
 */
export const workspaceOf = (() => {
	const roots = new Map<string, Promise<WorkspaceViaLS | undefined>>();
	return async (uri: string): Promise<WorkspaceViaLS | undefined> => {
		const folderUri = await folderUriOf(uri);
		// A document outside every folder is its own root.
		const rootUri = folderUri ?? uri;
		let workspace = roots.get(rootUri);
		if (!workspace && (folderUri || (documents.get(uri) && /^(file|untitled):.*\.(cls|mac|int|inc)$/i.test(uri)))) {
			const folderPath = folderUri?.startsWith("file:") ? URI.parse(folderUri).fsPath : undefined;
			workspace = createWorkspaceViaLS(rootUri, folderPath, () => roots.delete(rootUri));
			roots.set(rootUri, workspace);
		}
		return workspace;
	};
})();

connection.onNotification(
	"intersystems/ascot/settingsChange",
	sequential("[ascot] a settings change", async ({ rootUri, settings }: AscotSettingsChange) => {
		const { style, declarations, diagnostics } = settings;
		const workspace = await workspaceOf(rootUri);
		if (workspace) {
			if (style !== undefined) {
				await workspace.setStyle(style);
			}
			if (declarations !== undefined) {
				await workspace.setEnv(declarations);
			}
			if (diagnostics !== undefined) {
				await workspace.setDiagnostics(diagnostics);
			}
			connection.languages.diagnostics.refresh();
			connection.languages.inlayHint.refresh();
		}
	}),
);
connection.onNotification("intersystems/ascot/trace", (on) => {
	tracing = on;
});
