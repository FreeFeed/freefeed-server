import { METHODS } from 'http';

import type { Context, Next } from 'koa';

/**
 * Allows POST requests to override the HTTP method via the `_method` field in
 * the request body. The field is removed from the body.
 */
export function methodOverrideMiddleware(ctx: Context, next: Next) {
  const { request } = ctx;

  if (
    request.method === 'POST' &&
    request.body &&
    typeof request.body === 'object' &&
    '_method' in request.body
  ) {
    const method: unknown = request.body._method;
    Reflect.deleteProperty(request.body, '_method');

    if (typeof method === 'string' && METHODS.includes(method.toUpperCase())) {
      request.method = method.toUpperCase();
    }
  }

  return next();
}
