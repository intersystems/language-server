import { workspace } from "vscode";

import axios, { AxiosRequestConfig, AxiosResponse } from "axios";
import * as https from "https";

import { client, getCookies, updateCookies } from "./extension";
import { ServerSpec } from "../../common/out/types";

/**
 * GET /doc/ for a server document: its text, or a 304 when the server still has the version in the reader's `if-none-match`.
 * The last answer for each document is shared by every reader for five seconds.
 */
const makeDocRESTRequest = (() => {
	const map = new Map<string, Promise<AxiosResponse<any> | undefined>>();
	return async (
		api: number,
		path: string,
		server: ServerSpec,
		params?: AxiosRequestConfig["params"],
		// `if-none-match` is the version the reader has: the server answers 304, without the text, if it still has that one.
		headers?: { "if-none-match"?: string },
		accept?: number[],
	) => {
		const key = `${server.username}@${server.host}:${server.port}${server.pathPrefix}/${server.namespace}${path}?${JSON.stringify(params ?? null)}`;
		let responseCache = map.get(key);
		// No await without an entry: concurrent readers must find the request in the map.
		const response = responseCache && (await responseCache);
		const version = headers?.["if-none-match"];
		// A 200 has the text.
		// A reader with a version takes the text, or the word that its version is still the server's.
		// A reader without a version needs the text.
		if (version ? response?.status === 200 || response?.headers.etag === version : response?.status === 200) {
			return response;
		} else {
			responseCache = makeRESTRequestInternal("GET", api, path, server, undefined, undefined, params, headers, accept);
			map.set(key, responseCache);
			setTimeout(() => map.get(key) === responseCache && map.delete(key), 5000);
			return responseCache;
		}
	};
})();

/**
 * Send a REST request to an InterSystems server.
 * A GET /doc/ request goes through `makeDocRESTRequest`, whose answer may be up to five seconds old.
 *
 * @param method The REST method.
 * @param api The version of the Atelier API required for this request.
 * @param path The path portion of the URL.
 * @param server The server to send the request to.
 * @param data Optional request data. Usually passed for POST requests.
 * @param checksum Optional checksum. Only passed for SASchema requests.
 * @param params Optional URL parameters. Only passed for GET /doc/ requests.
 * @param headers Optional request headers.
 * @param accept Optional statuses besides 2xx that are the response, not a failure.
 */
export async function makeRESTRequest(
	method: "GET" | "POST" | "HEAD",
	api: number,
	path: string,
	server: ServerSpec,
	data?: any,
	checksum?: string,
	params?: AxiosRequestConfig["params"],
	headers?: Record<string, string>,
	accept?: number[],
): Promise<AxiosResponse<any> | undefined> {
	if (method == "GET" && path.startsWith("/doc/")) {
		return makeDocRESTRequest(api, path, server, params, headers, accept);
	}
	return makeRESTRequestInternal(method, api, path, server, data, checksum, params, headers, accept);
}

async function makeRESTRequestInternal(
	method: "GET" | "POST" | "HEAD",
	api: number,
	path: string,
	server: ServerSpec,
	data?: any,
	checksum?: string,
	params?: AxiosRequestConfig["params"],
	headers?: Record<string, string>,
	accept?: number[],
): Promise<AxiosResponse<any> | undefined> {
	if (!server?.host || !server.active) {
		// No server connection is configured or it's inactive
		return undefined;
	}
	if (api > server.apiVersion) {
		// The server doesn't support the Atelier API version required to make this request
		client.warn(
			"Cannot make required REST request to server " +
				`${server.serverName !== "" ? `'${server.serverName}'` : `${server.host}:${server.port}${server.pathPrefix}`} ` +
				`because it does not support the '${path}' endpoint, which requires Atelier API version ${api}.`,
		);
		return undefined;
	}
	if (!server.credentials) {
		// A username without a password isn't allowed
		client.warn("Cannot make required REST request because the configured server connection is not authorized");
		return undefined;
	}

	// Build the URL
	const url = encodeURI(
		`${server.scheme}://${server.host}:${server.port}${server.pathPrefix}/api/atelier/${api ? `v${server.apiVersion}/${server.namespace}${path}` : ""}`,
	);

	// Create the HTTPS agent
	const httpsAgent = new https.Agent({ rejectUnauthorized: workspace.getConfiguration("http").get("proxyStrictSSL") });

	// Get the cookies
	let cookies: string[] = getCookies(server);

	// Make the request
	try {
		let respdata: AxiosResponse;
		if (checksum !== undefined) {
			// This is a SASchema request

			// Make the initial request
			respdata = await axios.request({
				method: "GET",
				url: url,
				headers: {
					"if-none-match": checksum,
					Cookie: cookies.join(" "),
				},
				withCredentials: true,
				httpsAgent,
				validateStatus: function (status) {
					return status < 500;
				},
			});
			cookies = updateCookies(respdata.headers["set-cookie"] || [], server);
			if (respdata.status === 202) {
				// The schema is being recalculated so we need to make another call to get it
				respdata = await axios.request({
					method: "GET",
					url: url,
					withCredentials: true,
					httpsAgent,
					headers: {
						Cookie: cookies.join(" "),
					},
				});
				updateCookies(respdata.headers["set-cookie"] || [], server);
				return respdata;
			} else if (respdata.status === 304) {
				// The schema hasn't changed
				return undefined;
			} else if (respdata.status === 401) {
				// Either we had no cookies or they expired, so resend the request with basic auth
				respdata = await axios.request({
					method: "GET",
					url: url,
					...server.credentials,
					headers: {
						...(server.credentials?.headers || {}),
						"if-none-match": checksum,
					},
					withCredentials: true,
					httpsAgent,
				});
				cookies = updateCookies(respdata.headers["set-cookie"] || [], server);
				if (respdata.status === 202) {
					// The schema is being recalculated so we need to make another call to get it
					respdata = await axios.request({
						method: "GET",
						url: url,
						withCredentials: true,
						httpsAgent,
						headers: {
							Cookie: cookies.join(" "),
						},
					});
					updateCookies(respdata.headers["set-cookie"] || [], server);
					return respdata;
				} else if (respdata.status === 304) {
					// The schema hasn't changed
					return undefined;
				} else {
					// We got the schema
					return respdata;
				}
			} else {
				// We got the schema
				return respdata;
			}
		} else {
			// This is a different request
			if (data !== undefined) {
				respdata = await axios.request({
					method: method,
					url: url,
					data: data,
					headers: {
						"Content-Type": "application/json",
						Cookie: cookies.join(" "),
					},
					withCredentials: true,
					httpsAgent,
					validateStatus: function (status) {
						return status < 500;
					},
				});
				if (respdata.status === 401) {
					// Either we had no cookies or they expired, so resend the request with basic auth
					respdata = await axios.request({
						method: method,
						url: url,
						data: data,
						...server.credentials,
						headers: {
							...(server.credentials?.headers || {}),
							"Content-Type": "application/json",
						},
						withCredentials: true,
						httpsAgent,
					});
				}
				updateCookies(respdata.headers["set-cookie"] || [], server);
			} else {
				respdata = await axios.request({
					method: method,
					url: url,
					withCredentials: true,
					httpsAgent,
					params,
					headers: {
						...headers,
						Cookie: cookies.join(" "),
					},
					validateStatus: function (status) {
						return status < 500;
					},
				});
				if (respdata.status === 401 && api) {
					// api is only 0 when calling HEAD / to log out of the session
					// Either we had no cookies or they expired, so resend the request with basic auth
					respdata = await axios.request({
						method: method,
						url: url,
						...server.credentials,
						...(headers && { headers: { ...headers, ...server.credentials?.headers } }),
						// Without `validateStatus` only a 2xx is accepted here: `accept` widens it.
						...(accept && { validateStatus: (status) => (status >= 200 && status < 300) || accept.includes(status) }),
						withCredentials: true,
						httpsAgent,
						params,
					});
				}
				updateCookies(respdata.headers["set-cookie"] || [], server);
			}
			return respdata;
		}
	} catch (error) {
		const errorString =
			typeof error == "string" ? error : error instanceof Error ? error.toString() : JSON.stringify(error);
		client.warn(`Error making REST request ${method} ${path}: ${errorString}`);
		return undefined;
	}
}
