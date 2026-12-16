import type { NextFunction, Request, RequestHandler, Response } from 'express';

export interface SuccessResponse<T> {
  success: true;
  data: T;
  requestId?: string;
  meta?: Record<string, unknown>;
}

export function sendSuccess<T>(
  res: Response,
  data: T,
  statusCode = 200,
  meta?: Record<string, unknown>,
): void {
  const payload: SuccessResponse<T> = {
    success: true,
    data,
    ...(res.req.requestId ? { requestId: res.req.requestId } : {}),
    ...(meta ? { meta } : {}),
  };
  res.status(statusCode).json(payload);
}

export type AsyncRequestHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => Promise<void>;

export function asyncHandler(handler: AsyncRequestHandler): RequestHandler {
  return (req, res, next) => {
    void handler(req, res, next).catch(next);
  };
}
