'use strict';

// yargs 18 made require('yargs') a factory. Nx 24 still uses the yargs 17
// singleton interface through tslib.__importStar, which copies only own
// properties. Expose a flattened singleton while the underlying
// implementation remains the patched yargs 18 release.
const factory = require('yargs18');
const singleton = factory(process.argv.slice(2));
const compat = {};

for (let value = singleton; value && value !== Object.prototype; value = Object.getPrototypeOf(value)) {
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key in compat || key === 'constructor') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    if (typeof descriptor.value === 'function') {
      compat[key] = descriptor.value.bind(singleton);
    } else if ('value' in descriptor) {
      compat[key] = descriptor.value;
    } else {
      Object.defineProperty(compat, key, {
        enumerable: true,
        configurable: true,
        get: () => singleton[key],
        set: v => {
          singleton[key] = v;
        },
      });
    }
  }
}

module.exports = compat;
