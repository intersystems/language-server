import { Location, ReferenceParams } from "vscode-languageserver/node";
import { workspaceOfDoc } from "../ascot";

export async function onReferences(params: ReferenceParams): Promise<Location[]> {
	const workspace = await workspaceOfDoc(params.textDocument.uri);
	return (
		(await workspace?.references(params.textDocument.uri, params.position, params.context.includeDeclaration)) ?? []
	);
}
