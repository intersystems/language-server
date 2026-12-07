import { Atelier, createWorkspace, type Doc, type Style, type Workspace } from "@intersystems-community/ascot";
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
	/** `typeAnnotation` is the value of `intersystems.language-server.ascot.typeAnnotation`. */
	setInlayHints(typeAnnotation: string): Promise<void>;
};

/** ascot's workspace adapted to the language server */
export type WorkspaceViaLS = Omit<Workspace, keyof ViaLS | "open" | "close"> & ViaLS;

/** The uri of the workspace folder that is, or holds, a uri, as VS Code resolves it; none for a uri outside every folder. */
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
	try {
		const ascot = traced(await createWorkspace());
		const filePathOf = (fileName: string) => (folderPath && fileName ? path.resolve(folderPath, fileName) : undefined);
		// ascot's environment is the declarations and then the server, set together: each is kept for when the other changes.
		let declarations = "";
		let server: ServerSpec | undefined;
		const setEnv = async () => {
			const filePath = filePathOf(declarations);
			// ascot asks the sources in order: the declarations, then the server.
			const atelier = server ? [traced(new AtelierViaLS(server))] : [];
			try {
				await ascot.setEnv([filePath ? await fs.promises.readFile(filePath) : "latest", ...atelier]);
			} catch (error) {
				void connection.window.showWarningMessage(`ascot cannot use the declaration file ${filePath}: ${error}`);
				await ascot.setEnv(["latest", ...atelier]);
			}
		};
		const workspace: WorkspaceViaLS = Object.assign(Object.create(ascot), {
			open: undefined,
			close: undefined,
			async sync(uri: string): Promise<string[]> {
				if (uri === rootUri && !documents.get(uri) && (await folderUriOf(uri)) !== uri) {
					// The root is gone: its document was closed, or its folder left the window.
					removeRoot();
					return [];
				} else {
					// `open` replaces a document: close only where nothing is at the uri itself any more.
					let stale: string[] | undefined;
					for await (const [documentUri, text] of documentTextsUnder(uri)) {
						stale ??= documentUri === uri ? [] : await ascot.close(uri);
						stale.push(...(await ascot.open(documentUri, text)));
					}
					return stale ?? (await ascot.close(uri));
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
				declarations = fileName;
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
			async setInlayHints(typeAnnotation: string): Promise<void> {
				type Options = Parameters<Workspace["setInlayHints"]>[0];
				try {
					await ascot.setInlayHints({ typeAnnotation: (typeAnnotation || "as") as Options["typeAnnotation"] });
				} catch (error) {
					connection.console.error(`[ascot] the type annotation of ${rootUri}: ${error}`);
				}
			},
		} satisfies ViaLS & { open: undefined; close: undefined });
		const settings: Record<string, unknown> =
			(await connection.workspace.getConfiguration({ scopeUri: rootUri, section: ASCOT_SECTION })) ?? {};
		await workspace.setStyle(String(settings.style ?? ""));
		await workspace.setServer();
		await workspace.setDeclarations(String(settings.declarations ?? ""));
		await workspace.setDiagnostics(String(settings.diagnostics ?? ""));
		await workspace.setInlayHints(String(settings.typeAnnotation ?? ""));
		await workspace.sync(rootUri);
		return workspace;
	} catch (error) {
		connection.console.error(`[ascot] unavailable for ${rootUri}: ${error}`);
		return undefined;
	}
}

/**
 * Each document at or under a uri with its text, read only when asked for: the class, routine and include files on
 * disk, then what the editor has open, whose text so wins. A document at the uri itself is the only one.
 */
async function* documentTextsUnder(uri: string): AsyncGenerator<[string, string]> {
	const document = documents.get(uri);
	if (document) {
		// A document the editor has open: nothing is under it, and the disk need not be asked.
		yield [uri, document.getText()];
	} else {
		const { scheme, fsPath } = URI.parse(uri);
		const listed = scheme === "file" ? await fs.promises.readdir(path.dirname(fsPath)).catch(() => []) : [];
		// By the name its directory lists: a volume blind to case finds a renamed file under its old name too.
		if (listed.some((name) => name.normalize() === path.basename(fsPath).normalize())) {
			const stat = await fs.promises.lstat(fsPath).catch(() => undefined);
			const under = await fs.promises.readdir(fsPath, { recursive: true, withFileTypes: true }).catch(() => []);
			// A link counts as no file.
			const filePaths = stat?.isFile()
				? [fsPath]
				: under.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
			for (const filePath of filePaths) {
				const text = /\.(cls|mac|int|inc)$/i.test(filePath)
					? await fs.promises.readFile(filePath, "utf-8").catch(() => undefined)
					: undefined;
				if (text !== undefined) {
					yield [URI.file(filePath).toString(), text];
				}
			}
		}
		for (const open of documents.all()) {
			if (open.uri.startsWith(`${uri}/`)) {
				yield [open.uri, open.getText()];
			}
		}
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
			if (change.typeAnnotation !== undefined) {
				await workspace.setInlayHints(change.typeAnnotation);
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
