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
import { ASCOT_SECTION } from "../../../common/out/types";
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

/** What the language server's adaptation puts in place of ascot's own methods. */
type ViaLS = {
	/** Brings a document or folder up to date; replaces `open` and `close`. */
	sync(uri: string): Promise<string[]>;
	/** `fileName` is the value of `intersystems.language-server.ascot.style`. */
	setStyle(fileName: string): Promise<void>;
	/** `fileName` is the value of `intersystems.language-server.ascot.declarations`. With `setServer`, replaces `setEnv`. */
	setDeclarations(fileName: string): Promise<void>;
	/** Takes the root's server connection as it is now. */
	setServer(): Promise<void>;
	/** `filter` is the value of `intersystems.language-server.ascot.diagnostics`. */
	setDiagnostics(filter: string): Promise<void>;
};

/** ascot's workspace adapted to the language server */
export type WorkspaceViaLS = Omit<Workspace, keyof ViaLS | "open" | "close"> & ViaLS;

/** The uri of the workspace folder that is, or holds, a uri, as VS Code resolves it. */
async function folderUriOf(uri: string): Promise<string | undefined> {
	return (await connection.sendRequest("intersystems/uri/workspaceFolder", uri)) ?? undefined;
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
	/** A document's text: the editor's where it has the document open, else the disk's; none where neither has it. */
	async function textOf(uri: string): Promise<string | undefined> {
		const { scheme, fsPath } = URI.parse(uri);
		const onDisk =
			documents.get(uri) || scheme !== "file"
				? undefined
				: await fs.promises.readFile(fsPath, "utf-8").catch(() => undefined);
		// After the read: the editor's text wins, also for a document opened meanwhile.
		return documents.get(uri)?.getText() ?? onDisk;
	}

	/** The documents at or under a uri: the class, routine and include files on disk, and what the editor has open. */
	async function documentUrisUnder(uri: string): Promise<string[]> {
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

		if (documents.get(uri)) {
			// A document the editor has open: nothing is under it, and the disk need not be asked.
			return [uri];
		} else {
			const { scheme, fsPath } = URI.parse(uri);
			const onDisk =
				scheme === "file" ? (await sourcePaths(fsPath)).map((sourcePath) => URI.file(sourcePath).toString()) : [];
			const inEditor = documents.keys().filter((docUri) => docUri.startsWith(`${uri}/`));
			return [...new Set([...onDisk, ...inEditor])];
		}
	}

	try {
		const ascot = traced(await createWorkspace());
		const filePathOf = (fileName: string) => (folderPath && fileName ? path.resolve(folderPath, fileName) : undefined);
		// ascot's environment is the declarations and then the server, set together: each is kept for when the other changes.
		let declarationsName = "";
		let server: ServerSpec | undefined;
		const setEnv = async () => {
			const filePath = filePathOf(declarationsName);
			// ascot asks the sources in order: the declarations, then the server.
			const withServer = (declarations: Env) => [declarations, ...(server ? [traced(new AtelierViaLS(server))] : [])];
			try {
				await ascot.setEnv(withServer(filePath ? await fs.promises.readFile(filePath) : "latest"));
			} catch (error) {
				void connection.window.showWarningMessage(`ascot cannot use the declaration file ${filePath}: ${error}`);
				await ascot.setEnv(withServer("latest"));
			}
		};
		const workspace: WorkspaceViaLS = Object.assign(Object.create(ascot), {
			open: undefined,
			close: undefined,
			async sync(uri: string): Promise<string[]> {
				if (uri === rootUri && !documents.get(uri) && (await folderUriOf(uri)) !== uri) {
					// The root is gone: its document was closed, or its folder left the window.
					// ascot's package lets go of a workspace once its checks are done; then it is collected.
					removeRoot();
					return [];
				} else {
					const documentUris = await documentUrisUnder(uri);
					// `open` replaces a document: close only where nothing is at the uri itself any more.
					const stale = documentUris.includes(uri) ? [] : await ascot.close(uri);
					for (const documentUri of documentUris) {
						const text = await textOf(documentUri);
						if (text !== undefined) {
							stale.push(...(await ascot.open(documentUri, text)));
						}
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
			async setDeclarations(fileName: string): Promise<void> {
				declarationsName = fileName;
				await setEnv();
			},
			async setServer(): Promise<void> {
				server = await getServerSpec(rootUri);
				await setEnv();
			},
			async setDiagnostics(filter: string): Promise<void> {
				try {
					await ascot.setDiagnostics([filter]);
				} catch (error) {
					connection.console.error(`[ascot] the diagnostics filter of ${rootUri}: ${error}`);
				}
			},
		} satisfies ViaLS & { open: undefined; close: undefined });
		// settings.json may hold any JSON value where a text is expected.
		const settings: Record<string, unknown> =
			(await connection.workspace.getConfiguration({ scopeUri: rootUri, section: ASCOT_SECTION })) ?? {};
		const asText = (value: unknown) => (typeof value === "string" ? value : "");
		await workspace.setStyle(asText(settings.style));
		// Both before the first environment.
		server = await getServerSpec(rootUri);
		await workspace.setDeclarations(asText(settings.declarations));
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
	"intersystems/ascot/change",
	sequential("[ascot] a change", async (change) => {
		const workspace = await workspaceOf(change.rootUri);
		if (workspace) {
			if (change.style !== undefined) {
				await workspace.setStyle(change.style);
			}
			if (change.declarations !== undefined) {
				await workspace.setDeclarations(change.declarations);
			}
			if (change.diagnostics !== undefined) {
				await workspace.setDiagnostics(change.diagnostics);
			}
			if (change.server !== undefined) {
				await workspace.setServer();
			}
			connection.languages.diagnostics.refresh();
			connection.languages.inlayHint.refresh();
		}
	}),
);
connection.onNotification("intersystems/ascot/trace", (on) => {
	tracing = on;
});
