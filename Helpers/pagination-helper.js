'use strict';

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const MAX_UNPAGINATED_LIMIT = 1000;

const hasPaginationParams = (options = {}) => {
  if (!options || typeof options !== 'object') return false;
  return options.page !== undefined || options.limit !== undefined || options.paginated === true;
};

const normalizePagination = (
  options = {},
  { defaultLimit = DEFAULT_PAGE_LIMIT, maxLimit = MAX_PAGE_LIMIT } = {}
) => {
  const safePage = Math.max(1, parseInt(options.page, 10) || 1);
  const safeLimit = Math.min(maxLimit, Math.max(1, parseInt(options.limit, 10) || defaultLimit));
  const skip = (safePage - 1) * safeLimit;
  return { page: safePage, limit: safeLimit, skip };
};

const buildPaginationMeta = (page, limit, total) => {
  const safeTotal = Math.max(0, Number(total) || 0);
  const totalPages = Math.max(1, Math.ceil(safeTotal / limit));
  return {
    page,
    limit,
    total: safeTotal,
    totalPages,
    hasPrev: page > 1,
    hasNext: page < totalPages,
    prevPage: page > 1 ? page - 1 : 1,
    nextPage: page < totalPages ? page + 1 : totalPages,
  };
};

module.exports = {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  MAX_UNPAGINATED_LIMIT,
  hasPaginationParams,
  normalizePagination,
  buildPaginationMeta,
};
