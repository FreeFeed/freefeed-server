import createDebug from 'debug';
import Raven from 'raven';
import config from 'config';

const debug = createDebug('freefeed:errors');

const sentryIsEnabled = 'sentryDsn' in config;

export function reportError(ctx) {
  return (err) => {
    const status = err?.status || 500;

    debug(err);

    if (status >= 500 && sentryIsEnabled) {
      Raven.captureException(err, { req: ctx.request });
    }

    const exposeMessage =
      status < 500 || err instanceof ServerErrorException || err?.expose === true;

    ctx.status = status;
    ctx.body = { err: (exposeMessage && err?.message) || 'Internal Server Error' };
  };
}

export class BadRequestException extends Error {
  constructor(message = 'Bad Request') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 400;
  }
}

export class NotAuthorizedException extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 401;
  }
}

export class ForbiddenException extends Error {
  constructor(message = 'Forbidden') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 403;
  }
}

export class NotFoundException extends Error {
  constructor(message = 'Not found') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 404;
  }
}

export class ValidationException extends Error {
  constructor(message = 'Invalid') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 422;
  }
}

export class TooManyRequestsException extends Error {
  constructor(message = 'Too Many Requests') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 429;
  }
}

export class ContentTooLargeException extends Error {
  constructor(message = 'Content Too Large') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 413;
  }
}

export class ConflictException extends Error {
  constructor(message = 'Conflict') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 409;
  }
}

export class ServerErrorException extends Error {
  constructor(message = 'Internal server error') {
    super(message);
    Error.captureStackTrace(this, this.constructor);
    this.status = 500;
  }
}
