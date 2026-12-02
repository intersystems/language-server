import { WorkspaceSymbolParams, SymbolInformation } from "vscode-languageserver";
import { connection } from "../utils/variables";
import { workspaceOfDoc } from "../ascot";

export const onWorkspaceSymbol = async (params: WorkspaceSymbolParams): Promise<SymbolInformation[]> => {
	const output: SymbolInformation[] = [];
	for (const folder of (await connection.workspace.getWorkspaceFolders()) ?? []) {
		if (folder.uri.startsWith("file:")) {
			const workspace = await workspaceOfDoc(folder.uri);
			output.push(...((await workspace?.workspaceSymbol(params.query)) ?? []));
		}
	}
	return output;
};
