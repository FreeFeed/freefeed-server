import fs from 'fs';

import createDebug from 'debug';
import Application from 'koa';
import type { DefaultState } from 'koa';
import config from 'config';
import { koaBody } from 'koa-body';
import morgan from 'koa-morgan';
import responseTime from 'koa-response-time';
import conditional from 'koa-conditional-get';
import etag from '@koa/etag';
import koaStatic from 'koa-static';
import mime from 'mime-types';
import requestId from 'koa-requestid';

import pkg from '../package.json' with { type: 'json' };

import { koaServerTiming } from './support/koa-server-timing';
import { originMiddleware } from './setup/initializers/origin';
import { maintenanceCheck } from './support/maintenance';
import { reportError } from './support/exceptions';
import { normalizeInputStrings } from './controllers/middlewares/normalize-input';
import type { AppContext } from './support/types';
import { apiVersionMiddleware } from './setup/initializers/api-version';
import { methodOverrideMiddleware } from './setup/initializers/method-override';
import { asyncContextMiddleware } from './support/app-async-context';
import { nodeDirname } from './support/node-dirname';

const __dirname = nodeDirname(import.meta.url);

const env = process.env.NODE_ENV || 'development';

class FreefeedApp extends Application<DefaultState, AppContext> {
  constructor(options: Record<string, unknown> | undefined = {}) {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore  // error in ts-definition
    super(options);

    if (config.trustProxyHeaders) {
      this.proxy = true;
      this.proxyIpHeader = config.proxyIpHeader;
    }

    this.context.config = config;
    this.context.port = process.env.PORT ? parseInt(process.env.PORT) : config.port;

    this.use(asyncContextMiddleware);

    this.use(
      koaBody({
        multipart: true,
        formLimit: config.attachments.fileSizeLimit,
        jsonLimit: config.attachments.fileSizeLimit,
        textLimit: config.attachments.fileSizeLimit,
        formidable: {
          maxFileSize: config.attachments.fileSizeLimit,
          allowEmptyFiles: true,
          // The default of 1 rejects empty files despite allowEmptyFiles.
          minFileSize: 0,
        },
        onError(err) {
          // formidable keeps the HTTP status in httpCode, Koa reads it from status
          const { httpCode } = err as { httpCode?: number };

          if (httpCode) {
            Object.assign(err, { status: httpCode, expose: httpCode < 500 });
          }

          throw err;
        },
      }),
    );
    this.use((ctx, next) => {
      // Compatibility fix with koa-body 4.*: use `{}` as default value of body
      // when it is empty.
      ctx.request.body ??= {};
      return next();
    });
    this.use(originMiddleware);
    this.use(apiVersionMiddleware);
    this.use(methodOverrideMiddleware);

    this.use(async (ctx, next) => {
      ctx.response.set('X-Freefeed-Server', pkg.version);
      await next();
    });

    const accessLogStream = fs.createWriteStream(`${__dirname}/../log/${env}.log`, { flags: 'a' });
    this.use(morgan('combined', { stream: accessLogStream }));

    if (config.logResponseTime) {
      // should be located BEFORE responseTime
      const timeLogger = createDebug('freefeed:request');
      this.use(async (ctx, next) => {
        await next();

        const time = ctx.response.get('X-Response-Time');
        const resource = (ctx.request.method + ctx.request.url).toLowerCase();

        timeLogger(resource, time);
      });
    }

    this.use(responseTime());
    this.use(koaServerTiming());

    if (config.attachments.storage.type === 'fs') {
      this.use(
        koaStatic(`${__dirname}/../${config.attachments.storage.rootDir}`, {
          setHeaders(res, filePath) {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

            const mimeType = mime.lookup(filePath) || 'application/octet-stream';

            if (!config.media.inlineMimeTypes.includes(mimeType)) {
              res.setHeader('Content-Disposition', 'attachment');
            }
          },
        }),
      );
    }

    this.use(maintenanceCheck);

    this.use(requestId({ expose: 'X-Request-Id', header: false, query: false }));

    this.use(async (ctx, next) => {
      try {
        await next();
      } catch (e) {
        reportError(ctx)(e);
      }
    });

    // naive (hash-based) implementation of ETags for dynamic content
    this.use(conditional());
    this.use(etag());
    this.use(normalizeInputStrings);
  }
}

export default FreefeedApp;
