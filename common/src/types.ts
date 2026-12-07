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

/** The section of ascot's settings, and the settings in it that are given to a root. */
export const ASCOT_SECTION = "intersystems.language-server.ascot";
export const ASCOT_SETTING_NAMES = ["style", "declarations", "diagnostics", "typeAnnotation"] as const;

/** What has changed for one root of ascot's: each field that is present. */
export interface AscotChange {
	/** The uri of a workspace folder, or of a document open outside every folder. */
	rootUri: string;
	/** A setting's new value as written, "" where none. */
	style?: string;
	declarations?: string;
	diagnostics?: string;
	typeAnnotation?: string;
	// The ascot side reads the latest server state itself, so it only needs to know that a change happened.
	server?: null;
}

/** What the client tells the server: each notification from its parameter to no answer. */
export interface ClientNotifications {
	"intersystems/server/connectionChange": () => void;
	"intersystems/server/passwordChange": (serverName: string) => void;
	"intersystems/ascot/change": (change: AscotChange) => void;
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
