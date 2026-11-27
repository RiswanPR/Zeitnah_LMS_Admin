'use strict';

/**
 * Escapes regex metacharacters in untrusted strings before passing to RegExp / $regex.
 *
 * @param {string} str
 * @param {number} [maxLength=200]
 * @returns {string}
 */
const escapeRegex = (str, maxLength = 200) => {
  return String(str ?? '')
    .slice(0, maxLength)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

module.exports = { escapeRegex };
