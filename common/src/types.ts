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
	headers?: Record<string, string>;
	accept?: number[];
}

export interface MakeRESTRequestResult {
	data: any;
	status: number;
}

export interface GetTextParams {
	uri: string;
	server: ServerSpec;
}

/** ascot's settings for a root, as the client resolves them: a file setting is its path, null where none is named. */
export type AscotSettings = {
	style: string | null;
	declarations: string | null;
	diagnostics: string;
};

/** The settings a configuration change gave a new value for one root. */
export type AscotSettingsChange = { root: string; settings: Partial<AscotSettings> };

export interface ProtocolMethods {
	"intersystems/ascot/settings": (root: string) => AscotSettings;
	"intersystems/server/resolveFromUri": (_: string) => Promise<ServerSpec | undefined>;
	"intersystems/uri/localToVirtual": (_: string) => string;
	"intersystems/uri/forDocument": (_: string) => string | null;
	"intersystems/uri/forTypeHierarchyClasses": (_: string[]) => string[];
	"intersystems/server/makeRESTRequest": (_: MakeRESTRequestParams) => Promise<MakeRESTRequestResult | undefined>;
	"intersystems/uri/getText": (_: GetTextParams) => Promise<string[]>;
}
