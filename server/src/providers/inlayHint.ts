import { InlayHint, InlayHintParams } from "vscode-languageserver/node";
import { workspaceOfDoc } from "../ascot";

export async function onInlayHint(params: InlayHintParams): Promise<InlayHint[]> {
	const workspace = await workspaceOfDoc(params.textDocument.uri);
	return (await workspace?.inlayHint(params.textDocument.uri, params.range)) ?? [];
}
