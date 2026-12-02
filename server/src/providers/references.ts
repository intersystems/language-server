import { Location, ReferenceParams } from "vscode-languageserver/node";
import { documents } from "../utils/variables";
import { workspaceOfDoc } from "../ascot";

export async function onReferences(params: ReferenceParams): Promise<Location[]> {
	const doc = documents.get(params.textDocument.uri);
	if (doc === undefined) {
		return [];
	}
	const workspace = await workspaceOfDoc(params.textDocument.uri);
	return (
		(await workspace?.references(params.textDocument.uri, params.position, params.context.includeDeclaration)) ?? []
	);
}
