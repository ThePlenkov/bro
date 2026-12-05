'use strict';

// raw-body 4 is ESM-only, while body-parser and the MCP SDK still use the
// raw-body 3 CommonJS callable shape. Node 22+ can require this dependency's
// synchronous ESM entry; re-export only the callable default.
module.exports = require('raw-body-esm').default;
