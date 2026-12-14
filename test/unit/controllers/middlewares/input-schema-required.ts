import expect from 'unexpected';
import { z } from 'zod';
import type { Context } from 'koa';

import { inputSchemaRequired } from '../../../../app/controllers/middlewares/input-schema-required';

describe('inputSchemaRequired (Zod)', () => {
  it('should replace ctx.request.body with parsed Zod data (stripping unknown fields and applying defaults)', async () => {
    const schema = z.object({
      title: z.string().trim(),
      count: z.number().default(1),
    });

    const ctx = {
      request: {
        body: { title: '  hello  ', extraField: 'should be stripped' },
      },
    } as unknown as Context;

    let called = false;
    await inputSchemaRequired(schema)(ctx, () => {
      called = true;
      return Promise.resolve();
    });

    expect(called, 'to be true');
    expect(ctx.request.body, 'to equal', { title: 'hello', count: 1 });
  });
});
