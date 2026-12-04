import { Uri, workspace } from "vscode";

import type { AscotSettings, AscotSettingsChange } from "../../common/out/types";

const SECTION = "intersystems.language-server.ascot";
const KEYS = ["style", "declarations", "diagnostics"] as const;

/**
 * The ascot settings that `changed` picks, with their values, for each root they concern.
 * A root is a workspace folder, or a document open outside every folder.
 */
export function ascotSettingsChanges(changed: (key: keyof AscotSettings, root: Uri) => boolean): AscotSettingsChange[] {
	const folders = (workspace.workspaceFolders ?? []).map((folder) => folder.uri);
	const lone = workspace.textDocuments.map((doc) => doc.uri).filter((uri) => !workspace.getWorkspaceFolder(uri));
	return [...folders, ...lone].flatMap((root) => {
		const config = workspace.getConfiguration(SECTION, root);
		// A setting comes as it is written in settings.json: any JSON value.
		const text = (value: unknown) => (typeof value === "string" ? value : "");
		const keys = KEYS.filter((key) => changed(key, root));
		const settings = Object.fromEntries(keys.map((key) => [key, text(config.get(key))]));
		return keys.length ? [{ rootUri: root.toString(), settings }] : [];
	});
}
