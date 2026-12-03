import * as path from "path";
import { ConfigurationChangeEvent, Uri, workspace } from "vscode";

import type { AscotSettings, AscotSettingsChange } from "../../common/out/types";

const SECTION = "intersystems.language-server.ascot";

/** ascot's settings for a root: a workspace folder, or a document outside every folder. */
export function ascotSettings(root: string): AscotSettings {
	const uri = Uri.parse(root);
	const config = workspace.getConfiguration(SECTION, uri);
	// A file is named relative to its folder; a lone document has none.
	const folder = uri.scheme === "file" && workspace.workspaceFolders?.some((f) => f.uri.toString() === root);
	const file = (name?: string) => (folder && name ? path.resolve(uri.fsPath, name) : null);
	return {
		style: file(config.get<string>("style")),
		declarations: file(config.get<string>("declarations")),
		diagnostics: config.get<string>("diagnostics") ?? "",
	};
}

/** For each root a configuration change touches, the settings it changed. */
export function ascotSettingsChanges(event: ConfigurationChangeEvent): AscotSettingsChange[] {
	const folders = (workspace.workspaceFolders ?? []).map((f) => f.uri);
	const lone = workspace.textDocuments.map((doc) => doc.uri).filter((uri) => !workspace.getWorkspaceFolder(uri));
	return [...folders, ...lone].flatMap((uri) => {
		const all = ascotSettings(uri.toString());
		const keys = (Object.keys(all) as (keyof AscotSettings)[]).filter((key) =>
			event.affectsConfiguration(`${SECTION}.${key}`, uri),
		);
		return keys.length
			? [{ root: uri.toString(), settings: Object.fromEntries(keys.map((key) => [key, all[key]])) }]
			: [];
	});
}
