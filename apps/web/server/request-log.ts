export const REQUEST_ID_HEADER = "x-request-id";
export type RouteHandler = (request: Request) => Response | Promise<Response>;
const LOWERCASE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Fields = {
  correlationId: string;
  route: string;
  method: string;
  status: number;
  startedAt: number;
  failed: boolean;
};
/** Keep a valid lower-case UUID; replace anything else with a fresh one. */
export function resolveRequestId(request: Request): string {
  const incoming = request.headers.get(REQUEST_ID_HEADER);
  return incoming !== null && LOWERCASE_UUID.test(incoming)
    ? incoming
    : crypto.randomUUID();
}
function logCompletion(f: Fields): void {
  console.log(
    JSON.stringify({
      correlationId: f.correlationId,
      route: f.route,
      method: f.method,
      status: f.status,
      durationMs: Math.round(performance.now() - f.startedAt),
      ...(f.failed ? { error: true } : {}),
    }),
  );
}
/* One JSON line per completion, fixed fields only: never URL/query/headers/body/thrown values. Errors log once (500) and rethrow. */
export function withRequestLog(
  route: string,
  handler: RouteHandler,
): (request?: Request) => Promise<Response> {
  return async (request?: Request): Promise<Response> => {
    const effective = request ?? new Request("http://localhost/");
    const startedAt = performance.now();
    const correlationId = resolveRequestId(effective);
    const fields = {
      correlationId,
      route,
      method: effective.method,
      startedAt,
    };
    let response: Response;
    try {
      response = await handler(effective);
    } catch (error) {
      logCompletion({ ...fields, status: 500, failed: true });
      throw error;
    }
    const logged = new Response(response.body, response);
    logged.headers.set(REQUEST_ID_HEADER, correlationId);
    logCompletion({ ...fields, status: logged.status, failed: false });
    return logged;
  };
}
