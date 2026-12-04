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
}

export interface MakeRESTRequestResult {
	data: any;
	status: number;
}

export interface GetTextParams {
	uri: string;
	server: ServerSpec;
}

/** The values of `intersystems.language-server.ascot.*` for one root; a file setting is the name as written, "" where none. */
export type AscotSettings = { style: string; declarations: string; diagnostics: string };

/** The ascot settings of one root that have a new value. `rootUri` is the uri of a workspace folder, or of a document open outside every folder. */
export type AscotSettingsChange = { rootUri: string; settings: Partial<AscotSettings> };

/** What the client tells the server: each notification from its parameter to no answer. */
export interface ClientNotifications {
	"intersystems/server/connectionChange": () => void;
	"intersystems/server/passwordChange": (serverName: string) => void;
	"intersystems/ascot/settingsChange": (change: AscotSettingsChange) => void;
	"intersystems/ascot/trace": (on: boolean) => void;
}

/** What the server asks the client: each method from its parameter to its answer. */
export interface ProtocolMethods {
	"intersystems/server/resolveFromUri": (_: string) => Promise<ServerSpec | undefined>;
	"intersystems/uri/localToVirtual": (_: string) => string;
	"intersystems/uri/forDocument": (_: string) => string | null;
	"intersystems/uri/workspaceFolder": (uri: string) => string | null;
	"intersystems/uri/forTypeHierarchyClasses": (_: string[]) => string[];
	"intersystems/server/makeRESTRequest": (_: MakeRESTRequestParams) => Promise<MakeRESTRequestResult | undefined>;
	"intersystems/uri/getText": (_: GetTextParams) => Promise<string[]>;
}
