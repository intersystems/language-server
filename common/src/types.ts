export interface ServerSpec {
	serverName: string;
	active: boolean;
	apiVersion: number;
	serverVersion: string;
	scheme: "http" | "https";
	https?: boolean;
	host: string;
	port: number;
	superserverPort?: number;
	pathPrefix: string;
	namespace: string;
	username: string;
	credentials?: {
		auth?: { username: string; password: string };
		headers?: Record<string, string>;
	};
}

export interface MakeRESTRequestParams {
	method: "GET" | "POST" | "HEAD";
	api: number;
	path: string;
	server: ServerSpec;
	data?: any;
	checksum?: string;
	params?: any;
}

export interface MakeRESTRequestResult {
	data: any;
}

export interface GetTextParams {
	uri: string;
	server: ServerSpec;
}

/** `version` is the `ts` of ascot's held copy. */
export interface GetDocParams {
	name: string;
	server: ServerSpec;
	version?: string;
}

/** "unchanged" when the server still has `version`. */
export type GetDocResult = { content: string[]; ts: string } | "unchanged" | "absent";

export interface ProtocolMethods {
	"intersystems/server/resolveFromUri": (_: string) => Promise<ServerSpec | undefined>;
	"intersystems/uri/localToVirtual": (_: string) => string;
	"intersystems/uri/forDocument": (_: string) => string | null;
	"intersystems/uri/forTypeHierarchyClasses": (_: string[]) => string[];
	"intersystems/server/makeRESTRequest": (_: MakeRESTRequestParams) => Promise<MakeRESTRequestResult | undefined>;
	"intersystems/uri/getText": (_: GetTextParams) => Promise<string[]>;
	"intersystems/server/getDoc": (_: GetDocParams) => Promise<GetDocResult | undefined>;
	/** null where the user set no indentation for ObjectScript. */
	"intersystems/editor/indentUnit": (folder: string) => string | null;
}
