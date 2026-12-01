import * as fs from "fs";
import * as path from "path";
import {
	DidChangeConfigurationNotification,
	DidChangeWatchedFilesNotification,
	FileChangeType,
	TextDocumentSyncKind,
	WatchKind,
	CodeActionKind,
} from "vscode-languageserver/node";
import { URI } from "vscode-uri";

import { onPrepare, onSubtypes, onSupertypes } from "./providers/typeHierarchy";
import { evaluatableExpression } from "./providers/evaluatableExpression";
import {
	addImportPackage,
	addMethod,
	addOverridableMembers,
	listImportPackages,
	listOverridableMembers,
	listParameterTypes,
	onCodeAction,
	onCodeActionResolve,
	validateOverrideCursor,
} from "./providers/refactoring";
import { onDocumentLinkResolve, onDocumentLinks } from "./providers/documentLink";
import { onDeclaration } from "./providers/declaration";
import { onTypeDefinition } from "./providers/typeDefinition";
import { onPrepareRename, onRenameRequest } from "./providers/rename";
import { onFoldingRanges } from "./providers/foldingRange";
import { onDocumentSymbol } from "./providers/documentSymbol";
import { onDefinition } from "./providers/definition";
import { onHover } from "./providers/hover";
import { onCompletion, onCompletionResolve, schemaCaches } from "./providers/completion";
import { onSignatureHelp } from "./providers/signatureHelp";
import { onDocumentFormatting, onDocumentRangeFormatting } from "./providers/formatting";
import { onDiagnostics } from "./providers/diagnostic";
import { onSemanticTokens, onSemanticTokensDelta } from "./providers/semanticTokens";
import { onReferences } from "./providers/references";
import { onWorkspaceSymbol } from "./providers/workspaceSymbol";
import { onInlayHint } from "./providers/inlayHint";
import { openDoc, closeDoc, closeLone, heldUnder, quickFixes, refreshSettings, setStartupScan } from "./ascot";

import { LanguageServerConfiguration, ServerSpec } from "./utils/types";
import {
	connection,
	documents,
	languageServerSettings,
	parsedDocuments,
	serverSpecs,
	tokenBuilders,
} from "./utils/variables";
import { parseDocument, getLegend } from "./parse/parse";
import { isolateEmbeddedLanguage, languageAtPosition } from "./providers/requestForwarding";

connection.onInitialize((params) => {
	setStartupScan(
		(async () => {
			try {
				for (const folder of params.workspaceFolders ?? []) {
					const folderURI = URI.parse(folder.uri);
					if (folderURI.scheme !== "file") continue;
					for (const filePath of await sourceFiles(folderURI.fsPath)) {
						const fileString = await fs.promises.readFile(filePath, "utf-8");
						await openDoc(URI.file(filePath).toString(), fileString, folder.uri);
					}
				}
			} catch (rawError) {
				// Every request waits on this promise, so it must not reject.
				console.log(rawError);
			}
		})(),
	);
	return {
		capabilities: {
			textDocumentSync: TextDocumentSyncKind.Full,
			completionProvider: {
				resolveProvider: true,
				triggerCharacters: [".", "$", "(", " ", "<", '"', "#", "^"],
			},
			hoverProvider: true,
			definitionProvider: true,
			referencesProvider: true,
			signatureHelpProvider: {
				triggerCharacters: ["(", ","],
				retriggerCharacters: [","],
			},
			documentFormattingProvider: true,
			documentRangeFormattingProvider: true,
			semanticTokensProvider: {
				legend: getLegend(),
				full: {
					delta: true,
				},
			},
			documentSymbolProvider: true,
			workspaceSymbolProvider: true,
			foldingRangeProvider: true,
			renameProvider: {
				prepareProvider: true,
			},
			typeDefinitionProvider: true,
			declarationProvider: true,
			codeActionProvider: {
				codeActionKinds: [CodeActionKind.Refactor, CodeActionKind.QuickFix],
				resolveProvider: true,
			},
			documentLinkProvider: {
				resolveProvider: true,
			},
			typeHierarchyProvider: true,
			diagnosticProvider: {
				interFileDependencies: false,
				workspaceDiagnostics: false,
			},
			inlayHintProvider: true,
		},
	};
});

connection.onInitialized(() => {
	// Register for relevant configuration changes.
	connection.client.register(DidChangeConfigurationNotification.type, {
		section: ["intersystems.language-server", "intersystems.servers", "objectscript.conn"],
	});
	// VS Code matches a glob by case on a case-sensitive file system.
	// A folder that comes or goes as a whole is reported without its files.
	connection.client.register(DidChangeWatchedFilesNotification.type, {
		watchers: [
			{ globPattern: "**/*.{[cC][lL][sS],[mM][aA][cC],[iI][nN][tT],[iI][nN][cC]}", kind: WatchKind.Change },
			{ globPattern: "**/*", kind: WatchKind.Create | WatchKind.Delete },
		],
	});
	refreshSettings();
});

const SOURCE = /\.(cls|mac|int|inc)$/i;

async function sourceFiles(dir: string): Promise<string[]> {
	try {
		const entries = await fs.promises.readdir(dir, { recursive: true, withFileTypes: true });
		return entries.filter((e) => e.isFile() && SOURCE.test(e.name)).map((e) => path.join(e.parentPath, e.name));
	} catch {
		return [];
	}
}

// An open file is the editor's, also one opened during the read.
async function reread(uri: string, deleted: boolean): Promise<string[]> {
	const text = deleted ? undefined : await readWorkspaceFile(uri);
	if (documents.get(uri)) return [];
	return text === undefined ? closeDoc(uri) : openDoc(uri, text);
}

// In order: a file deleted in one batch and created in the next must end up read.
let watched: Promise<void> = Promise.resolve();
connection.onDidChangeWatchedFiles(({ changes }) => {
	const batch = async () => {
		let stale = false;
		for (const { uri, type } of changes) {
			if (!uri.startsWith("file:")) continue;
			const affected: string[] = [];
			if (type === FileChangeType.Deleted) {
				for (const doc of heldUnder(uri)) affected.push(...(await reread(doc, true)));
			} else if (SOURCE.test(uri)) {
				affected.push(...(await reread(uri, false)));
			} else if (type === FileChangeType.Created) {
				for (const file of await sourceFiles(URI.parse(uri).fsPath)) {
					affected.push(...(await reread(URI.file(file).toString(), false)));
				}
			}
			// ascot names the document itself stale every time.
			stale ||= affected.some((doc) => documents.get(doc));
		}
		if (stale) connection.languages.diagnostics.refresh();
	};
	return (watched = watched.then(batch, batch));
});

connection.onExit(() => {
	process.exit();
});

connection.onDidChangeConfiguration(async () => {
	// Clear our caches
	languageServerSettings.clear();
	serverSpecs.clear();
	schemaCaches.clear();
	await refreshSettings();

	// Refresh the cached configuration settings for all open documents
	// This is done here because it's more efficient to pack everything into one request to the client
	const uris: string[] = documents.keys();
	const configs: LanguageServerConfiguration[] = await connection.workspace.getConfiguration(
		uris.map((uri) => {
			return { scopeUri: uri, section: "intersystems.language-server" };
		}),
	);
	configs.forEach((config, index) => languageServerSettings.set(uris[index], config));

	// Update diagnostics for all open documents
	connection.languages.diagnostics.refresh();
});

documents.onDidClose(async (e) => {
	parsedDocuments.delete(e.document.uri);
	tokenBuilders.delete(e.document.uri);
	serverSpecs.delete(e.document.uri);
	languageServerSettings.delete(e.document.uri);
	// Other files may still use a closed one, so ascot keeps it at its disk text.
	if (await closeLone(e.document.uri)) return;
	// The disk text may differ from the editor's and stale an open document.
	const affected = await reread(e.document.uri, false);
	if (affected.some((doc) => documents.get(doc))) connection.languages.diagnostics.refresh();
});

// A link counts as no file, as in the startup scan.
async function readWorkspaceFile(docURI: string): Promise<string | undefined> {
	const uri = URI.parse(docURI);
	if (uri.scheme !== "file") return undefined;
	try {
		if (!(await fs.promises.lstat(uri.fsPath)).isFile()) return undefined;
		return await fs.promises.readFile(uri.fsPath, "utf-8");
	} catch {
		return undefined;
	}
}

// The content of a text document has changed. This event is emitted
// when the text document first opened or when its content has changed.
documents.onDidChangeContent(async (change) => {
	// Clear the parsedDocuments value so we know to wait for an update elsewhere
	parsedDocuments.set(change.document.uri, undefined);
	const path = URI.parse(change.document.uri).path;
	parsedDocuments.set(
		change.document.uri,
		parseDocument(
			change.document.languageId,
			path.slice(path.lastIndexOf(".") + 1).toLowerCase(),
			change.document.getText(),
		).compressedlinearray,
	);
	const affected = await openDoc(change.document.uri, change.document.getText());
	// The client pulls again only the edited document unless asked.
	if (affected.some((uri) => uri !== change.document.uri)) {
		connection.languages.diagnostics.refresh();
	}
});

connection.onDocumentFormatting(onDocumentFormatting);

connection.onDocumentRangeFormatting(onDocumentRangeFormatting);

connection.onSignatureHelp(onSignatureHelp);

connection.onCompletion(onCompletion);

connection.onCompletionResolve(onCompletionResolve);

connection.onHover(onHover);

connection.onDefinition(onDefinition);

connection.onReferences(onReferences);

connection.languages.semanticTokens.on(onSemanticTokens);

connection.languages.semanticTokens.onDelta(onSemanticTokensDelta);

connection.onNotification("intersystems/server/passwordChange", (serverName: string) => {
	const invalid: string[] = [];
	for (const [uri, server] of serverSpecs.entries()) {
		if (server.serverName == serverName) {
			invalid.push(uri);
		}
	}
	for (const uri of invalid) {
		serverSpecs.delete(uri);
	}
	let toRemove: ServerSpec | undefined;
	for (const server of schemaCaches.keys()) {
		if (server.serverName == serverName) {
			toRemove = server;
			break;
		}
	}
	if (toRemove !== undefined) {
		schemaCaches.delete(toRemove);
	}
});

connection.onNotification("intersystems/server/connectionChange", () => {
	// Clear all cached server connection info
	serverSpecs.clear();
	schemaCaches.clear();
	refreshSettings();
});

connection.onNotification("intersystems/editor/indentUnitChange", refreshSettings);

connection.onDocumentSymbol(onDocumentSymbol);

connection.onWorkspaceSymbol(onWorkspaceSymbol);

connection.onFoldingRanges(onFoldingRanges);

connection.onPrepareRename(onPrepareRename);

connection.onRenameRequest(onRenameRequest);

connection.onTypeDefinition(onTypeDefinition);

connection.onDeclaration(onDeclaration);

connection.onRequest("intersystems/debugger/evaluatableExpression", evaluatableExpression);

connection.onRequest("intersystems/refactor/listOverridableMembers", listOverridableMembers);

connection.onRequest("intersystems/refactor/addOverridableMembers", addOverridableMembers);

connection.onRequest("intersystems/refactor/validateOverrideCursor", validateOverrideCursor);

connection.onRequest("intersystems/refactor/listParameterTypes", listParameterTypes);

connection.onRequest("intersystems/refactor/listImportPackages", listImportPackages);

connection.onRequest("intersystems/refactor/addImportPackage", addImportPackage);

connection.onRequest("intersystems/refactor/addMethod", addMethod);

// Upstream's handler returns early on a line whose braces don't pair, so ascot's fixes come first.
connection.onCodeAction(async (params) => {
	const { only, diagnostics } = params.context;
	const fixes =
		!Array.isArray(only) || only.includes(CodeActionKind.QuickFix)
			? await quickFixes(params.textDocument.uri, params.range, diagnostics)
			: [];
	const rest = await onCodeAction(params);
	return fixes.length ? [...fixes, ...(rest ?? [])] : rest;
});

connection.onCodeActionResolve(onCodeActionResolve);

connection.onDocumentLinks(onDocumentLinks);

connection.onDocumentLinkResolve(onDocumentLinkResolve);

connection.languages.typeHierarchy.onPrepare(onPrepare);

connection.languages.typeHierarchy.onSubtypes(onSubtypes);

connection.languages.typeHierarchy.onSupertypes(onSupertypes);

connection.onRequest("intersystems/embedded/languageAtPosition", languageAtPosition);

connection.onRequest("intersystems/embedded/isolateEmbeddedLanguage", isolateEmbeddedLanguage);

connection.languages.diagnostics.on(onDiagnostics);

connection.languages.inlayHint.on(onInlayHint);

documents.listen(connection);

connection.listen();
