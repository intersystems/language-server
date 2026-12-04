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
export const ASCOT_SETTING_NAMES = ["style", "declarations", "diagnostics"] as const;

/**
 * Something ascot depends on has changed for one root. `rootUri` is the uri of a workspace folder, or of a document
 * open outside every folder. A setting comes with its `value` as written, "" where none. `server` is the root's
 * server connection: the server asks for the new one itself.
 */
export type AscotChange =
	{ rootUri: string; name: (typeof ASCOT_SETTING_NAMES)[number]; value: string } | { rootUri: string; name: "server" };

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
