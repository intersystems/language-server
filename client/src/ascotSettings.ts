import { Uri, workspace } from "vscode";

import type { AscotSettings, AscotSettingsChange } from "../../common/out/types";

export const ASCOT_SECTION = "intersystems.language-server.ascot";
const SETTING_NAMES = ["style", "declarations", "diagnostics"] as const;

/**
 * For each root, the ascot settings that `hasChanged` picks, with their values as written.
 * A root is a workspace folder, or a document open outside every folder.
 */
export function ascotSettingsChanges(
	hasChanged: (name: keyof AscotSettings, rootUri: Uri) => boolean,
): AscotSettingsChange[] {
	const folderUris = (workspace.workspaceFolders ?? []).map((folder) => folder.uri);
	const outsideUris = workspace.textDocuments.map((doc) => doc.uri).filter((uri) => !workspace.getWorkspaceFolder(uri));
	return [...folderUris, ...outsideUris].flatMap((rootUri) => {
		const config = workspace.getConfiguration(ASCOT_SECTION, rootUri);
		// settings.json may hold any JSON value where a text is expected.
		const asText = (value: unknown) => (typeof value === "string" ? value : "");
		const names = SETTING_NAMES.filter((name) => hasChanged(name, rootUri));
		const settings = Object.fromEntries(names.map((name) => [name, asText(config.get(name))]));
		return names.length ? [{ rootUri: rootUri.toString(), settings }] : [];
	});
}
