import { Location, ReferenceParams } from "vscode-languageserver/node";
import { workspaceOf } from "../ascot";

export async function onReferences(params: ReferenceParams): Promise<Location[]> {
	const workspace = await workspaceOf(params.textDocument.uri);
	return (
		(await workspace?.references(params.textDocument.uri, params.position, params.context.includeDeclaration)) ?? []
	);
}
