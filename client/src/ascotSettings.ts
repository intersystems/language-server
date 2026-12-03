import * as path from "path";
import { ConfigurationChangeEvent, Uri, workspace } from "vscode";

import type { AscotSettings, AscotSettingsChange } from "../../common/out/types";

const SECTION = "intersystems.language-server.ascot";

/** ascot's settings for a root: a workspace folder, or a document outside every folder. */
export function ascotSettings(rootUri: string): AscotSettings {
	const uri = Uri.parse(rootUri);
	const config = workspace.getConfiguration(SECTION, uri);
	// A file is named relative to its folder; a lone document has none.
	const folder = uri.scheme === "file" && workspace.workspaceFolders?.some((f) => f.uri.toString() === rootUri);
	// A setting comes as it is written in settings.json: any JSON value.
	const text = (key: string) => {
		const value: unknown = config.get(key);
		return typeof value === "string" ? value : "";
	};
	const file = (key: string) => (folder && text(key) ? path.resolve(uri.fsPath, text(key)) : null);
	return { style: file("style"), declarations: file("declarations"), diagnostics: text("diagnostics") };
}

/** For each root a configuration change touches, the settings it changed. */
export function ascotSettingsChanges(event: ConfigurationChangeEvent): AscotSettingsChange[] {
	const folders = (workspace.workspaceFolders ?? []).map((f) => f.uri);
	return [...folders, ...loneDocuments()].flatMap((uri) => {
		const all = ascotSettings(uri.toString());
		// A lone document has no file setting to change.
		const keys = (Object.keys(all) as (keyof AscotSettings)[]).filter(
			(key) => (key === "diagnostics" || folders.includes(uri)) && event.affectsConfiguration(`${SECTION}.${key}`, uri),
		);
		return keys.length
			? [{ rootUri: uri.toString(), settings: Object.fromEntries(keys.map((key) => [key, all[key]])) }]
			: [];
	});
}

/** A root's sources are its declarations and then its server: after a connection change every root gets them again. */
export function ascotSourcesChanges(): AscotSettingsChange[] {
	const folders = (workspace.workspaceFolders ?? []).map((f) => f.uri);
	return [...folders, ...loneDocuments()].map((uri) => ({
		rootUri: uri.toString(),
		settings: { declarations: ascotSettings(uri.toString()).declarations },
	}));
}

const loneDocuments = () =>
	workspace.textDocuments.map((doc) => doc.uri).filter((uri) => !workspace.getWorkspaceFolder(uri));
