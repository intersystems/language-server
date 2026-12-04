import { Uri, workspace } from "vscode";

import type { AscotSettingChange } from "../../common/out/types";

export const ASCOT_SECTION = "intersystems.language-server.ascot";
export const ASCOT_SETTING_NAMES = ["style", "declarations", "diagnostics"] as const;

/** Every root: a workspace folder, or a document open outside every folder. */
export function ascotRootUris(): Uri[] {
	const folderUris = (workspace.workspaceFolders ?? []).map((folder) => folder.uri);
	const outsideUris = workspace.textDocuments.map((doc) => doc.uri).filter((uri) => !workspace.getWorkspaceFolder(uri));
	return [...folderUris, ...outsideUris];
}

/** One ascot setting of one root as it is now, for the server. */
export function ascotSetting(rootUri: Uri, name: AscotSettingChange["name"]): AscotSettingChange {
	const value: unknown = workspace.getConfiguration(ASCOT_SECTION, rootUri).get(name);
	// settings.json may hold any JSON value where a text is expected.
	return { rootUri: rootUri.toString(), name, value: typeof value === "string" ? value : "" };
}
