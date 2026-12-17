import { z } from 'zod';

export const DEFAULT_PAGE = 1;
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

function parsePositiveIntParam(defaultValue: number, max?: number) {
  return z.preprocess(
    (val) => {
      if (val === undefined || val === null || val === '') {
        return defaultValue;
      }
      if (typeof val === 'string') {
        if (!/^\d+$/.test(val.trim())) {
          return Number.NaN;
        }
        return Number(val.trim());
      }
      return val;
    },
    max !== undefined
      ? z.number().int().min(1).max(max)
      : z.number().int().min(1),
  );
}

export const paginationQuerySchema = z.object({
  page: parsePositiveIntParam(DEFAULT_PAGE),
  limit: parsePositiveIntParam(DEFAULT_LIMIT, MAX_LIMIT),
});

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export function getPaginationOffset(page: number, limit: number): number {
  return (page - 1) * limit;
}

export function buildPaginationMeta(
  page: number,
  limit: number,
  total: number,
): PaginationMeta {
  const safeTotal = Math.max(0, total);
  return {
    page,
    limit,
    total: safeTotal,
    totalPages: safeTotal === 0 ? 0 : Math.ceil(safeTotal / limit),
  };
}
