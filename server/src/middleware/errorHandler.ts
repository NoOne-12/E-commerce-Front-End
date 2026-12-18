import { Prisma } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { isProduction } from '../config/env.js';
import { logger } from '../config/logger.js';
import { isDatabaseUnavailableError } from '../config/prisma.js';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
}

interface BodyParserError extends Error {
  type?: string;
  status?: number;
}

function isMalformedJsonError(err: unknown): err is BodyParserError {
  if (!(err instanceof Error)) return false;
  const parserErr = err as BodyParserError;
  return parserErr.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err);
}

function isPayloadTooLargeError(err: unknown): err is BodyParserError {
  if (!(err instanceof Error)) return false;
  const parserErr = err as BodyParserError;
  return parserErr.type === 'entity.too.large' || parserErr.status === 413;
}

function sendErrorResponse(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  requestId?: string,
  details?: unknown,
): void {
  res.status(statusCode).json({
    success: false,
    code,
    message,
    requestId,
    ...(details !== undefined ? { details } : {}),
  });
}

export function createErrorHandler(prodMode = isProduction) {
  return function errorHandlerMiddleware(
    err: unknown,
    req: Request,
    res: Response,
    _next: NextFunction,
  ): void {
    if (err instanceof ZodError) {
      sendErrorResponse(
        res,
        400,
        'VALIDATION_ERROR',
        'Request validation failed',
        req.requestId,
        err.flatten().fieldErrors,
      );
      return;
    }

    if (isMalformedJsonError(err)) {
      sendErrorResponse(res, 400, 'INVALID_JSON', 'Malformed JSON request body', req.requestId);
      return;
    }

    if (isPayloadTooLargeError(err)) {
      sendErrorResponse(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds size limit', req.requestId);
      return;
    }

    if (err instanceof AppError) {
      sendErrorResponse(res, err.statusCode, err.code, err.message, req.requestId, err.details);
      return;
    }

    if (isDatabaseUnavailableError(err)) {
      logger.error('Database infrastructure error', {
        requestId: req.requestId,
        method: req.method,
        path: req.path,
        error: err,
      });
      sendErrorResponse(res, 503, 'DATABASE_UNAVAILABLE', 'Database service unavailable', req.requestId);
      return;
    }

    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2002') {
        sendErrorResponse(res, 409, 'CONFLICT', 'Resource already exists', req.requestId);
        return;
      }
      if (err.code === 'P2025') {
        sendErrorResponse(res, 404, 'NOT_FOUND', 'Requested resource was not found', req.requestId);
        return;
      }
      if (err.code === 'P2003') {
        sendErrorResponse(res, 400, 'REFERENCE_VIOLATION', 'Invalid resource reference', req.requestId);
        return;
      }
      if (err.code === 'P2034') {
        sendErrorResponse(
          res,
          409,
          'TRANSACTION_CONFLICT',
          'Transaction failed due to a write conflict or deadlock',
          req.requestId,
        );
        return;
      }
    }

    logger.error('Unhandled server error', {
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      error: err,
    });

    sendErrorResponse(
      res,
      500,
      'INTERNAL_SERVER_ERROR',
      prodMode
        ? 'An unexpected error occurred'
        : err instanceof Error
          ? err.message
          : 'An unexpected error occurred',
      req.requestId,
    );
  };
}

export const errorHandler = createErrorHandler();
