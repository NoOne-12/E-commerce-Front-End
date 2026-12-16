import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';

export interface ValidationSchemas<
  TBody extends z.ZodTypeAny = z.ZodTypeAny,
  TParams extends z.ZodTypeAny = z.ZodTypeAny,
  TQuery extends z.ZodTypeAny = z.ZodTypeAny,
> {
  body?: TBody;
  params?: TParams;
  query?: TQuery;
}

export interface ValidatedData<TBody = unknown, TParams = unknown, TQuery = unknown> {
  body: TBody;
  params: TParams;
  query: TQuery;
}

declare module 'express-serve-static-core' {
  interface Request {
    validated?: ValidatedData;
  }
}

export function validateRequest<
  TBody extends z.ZodTypeAny = z.ZodUndefined,
  TParams extends z.ZodTypeAny = z.ZodUndefined,
  TQuery extends z.ZodTypeAny = z.ZodUndefined,
>(schemas: ValidationSchemas<TBody, TParams, TQuery>): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    try {
      const validated: ValidatedData = {
        body: schemas.body ? schemas.body.parse(req.body) : req.body,
        params: schemas.params ? schemas.params.parse(req.params) : req.params,
        query: schemas.query ? schemas.query.parse(req.query) : req.query,
      };
      req.validated = validated;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function getValidated<TBody = unknown, TParams = unknown, TQuery = unknown>(
  req: Request,
): ValidatedData<TBody, TParams, TQuery> {
  if (!req.validated) {
    throw new Error('Request has not passed through validateRequest middleware');
  }
  return req.validated as ValidatedData<TBody, TParams, TQuery>;
}
