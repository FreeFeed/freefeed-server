import expect from 'unexpected';

import {
  BadRequestException,
  ServerErrorException,
  reportError,
} from '../../../app/support/exceptions';

describe('reportError', () => {
  it('should hide internal error message for unhandled 500 errors', () => {
    const ctx = { request: {} };
    reportError(ctx)(new Error('syntax error at or near "SELECT"'));
    expect(ctx, 'to satisfy', {
      status: 500,
      body: { err: 'Internal Server Error' },
    });
  });

  it('should expose message for 4xx errors', () => {
    const ctx = { request: {} };
    reportError(ctx)(new BadRequestException('Invalid parameter'));
    expect(ctx, 'to satisfy', {
      status: 400,
      body: { err: 'Invalid parameter' },
    });
  });

  it('should expose message for explicit ServerErrorException', () => {
    const ctx = { request: {} };
    reportError(ctx)(new ServerErrorException('Translation service unavailable'));
    expect(ctx, 'to satisfy', {
      status: 500,
      body: { err: 'Translation service unavailable' },
    });
  });
});
