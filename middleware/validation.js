'use strict';

const { ObjectId } = require('mongodb');

/**
 * Validate route, body, or query parameters that must be valid MongoDB ObjectIds.
 */
const validateObjectIds = (paramNames = []) => {
  return (req, res, next) => {
    for (const name of paramNames) {
      const value = req.params?.[name] || req.body?.[name] || req.query?.[name];
      if (value && !ObjectId.isValid(value)) {
        if (
          req.xhr ||
          req.headers?.accept?.indexOf('json') > -1 ||
          req.is?.('json') ||
          req.method === 'POST'
        ) {
          return res.status(400).json({
            success: false,
            error: `Invalid parameter: ${name}`,
            message: `Invalid identifier: ${name}`,
          });
        }
        return res.status(400).render('error', { message: `Invalid identifier: ${name}` });
      }
    }
    next();
  };
};

module.exports = {
  validateObjectIds,
};
