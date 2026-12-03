import { InlayHint, InlayHintParams } from "vscode-languageserver/node";
import { workspaceOf } from "../ascot";

export async function onInlayHint(params: InlayHintParams): Promise<InlayHint[]> {
	const workspace = await workspaceOf(params.textDocument.uri);
	return (await workspace?.inlayHint(params.textDocument.uri, params.range)) ?? [];
}
