/** `res`, or an error naming `what` failed, with the start of the response body. */
export async function ensureOk(res: Response, what: string): Promise<Response> {
	if (!res.ok) throw new Error(`${what} failed: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
	return res;
}
