'use strict';

// Subpath parity with require('yargs/yargs'): callers that ask for the
// factory receive the real yargs 18 factory rather than the singleton.
module.exports = require('yargs18');
