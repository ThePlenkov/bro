import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import * as clients from './clients.ts';
import { bundleReceiptPath, ensureReceipt, fileReceiptPath } from './install-receipt.ts';
import * as plugins from './plugins.ts';
import { tmpDir } from './testrepo.ts';

/** The client and plugin spellings share one adapter mutation
 *  implementation since bro-kur — clients.ts delegates to plugins.ts.
 *  Provenance behavior must still prove both entry surfaces route it
 *  correctly, but the scenarios live once here rather than as copies in
 *  two test files. */
const surfaces = [
  { label: 'clients', install: clients.installClient, uninstall: clients.uninstallClient },
  { label: 'plugins', install: plugins.installClient, uninstall: plugins.uninstallClient },
];

const linuxOnly = { skip: process.platform !== 'linux' };
const staleAdapter = '// older bro build\nexport default {id:"bro",server:BroPlugin}\n';

function fixture(): {
  opts: clients.MutateOpts;
  globalDir: string;
  piGlobal: string;
} {
  const cwd = tmpDir('bro-provenance-cwd-');
  const xdg = tmpDir('bro-provenance-xdg-');
  const piAgent = join(xdg, 'pi-agent');
  return {
    opts: {
      dryRun: false,
      force: false,
      cwd,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: xdg,
        PI_CODING_AGENT_DIR: piAgent,
      },
    },
    globalDir: join(xdg, 'opencode', 'plugins', 'bro'),
    piGlobal: join(piAgent, 'extensions', 'bro.ts'),
  };
}

function seedBundle(globalDir: string, content: string): string {
  mkdirSync(globalDir, { recursive: true });
  const path = join(globalDir, 'index.ts');
  writeFileSync(path, content);
  ensureReceipt(bundleReceiptPath(globalDir), [{ name: 'index.ts', content }]);
  return path;
}

for (const surface of surfaces) {
  describe(`${surface.label} adapter provenance`, () => {
    test('an unreceipted stale adapter refuses overwrite even when the sentinel is recognized', () => {
      const f = fixture();
      mkdirSync(f.globalDir, { recursive: true });
      writeFileSync(
        join(f.globalDir, 'index.ts'),
        '// older bro build\nexport default {id:"bro",server:bro}\n'
      );
      const out = surface.install('opencode', ['global'], f.opts);
      assert.equal(out[0]!.action, 'refused');
      assert.match(out[0]!.note ?? '', /stale or edited/);
      const forced = surface.install('opencode', ['global'], { ...f.opts, force: true });
      assert.equal(forced[0]!.action, 'updated');
    });

    test('bundle install refuses a hand-edited bro copy without --force', () => {
      const f = fixture();
      surface.install('opencode', ['global'], f.opts);
      const path = join(f.globalDir, 'index.ts');
      const edited = `${readFileSync(path, 'utf8')}// user edit\n`;
      writeFileSync(path, edited);
      const out = surface.install('opencode', ['global'], f.opts);
      assert.equal(out[0]!.action, 'refused');
      assert.match(out[0]!.note ?? '', /stale or edited/);
      assert.equal(readFileSync(path, 'utf8'), edited);
      const forced = surface.install('opencode', ['global'], { ...f.opts, force: true });
      assert.equal(forced[0]!.action, 'updated');
      assert.notEqual(readFileSync(path, 'utf8'), edited);
    });

    test('file install refuses a hand-edited bro copy without --force', linuxOnly, () => {
      const f = fixture();
      surface.install('pi', ['global'], f.opts);
      const edited = `${readFileSync(f.piGlobal, 'utf8')}// user edit\n`;
      writeFileSync(f.piGlobal, edited);
      const out = surface.install('pi', ['global'], f.opts);
      assert.equal(out[0]!.action, 'refused');
      assert.match(out[0]!.note ?? '', /stale or edited/);
      assert.equal(readFileSync(f.piGlobal, 'utf8'), edited);
      const forced = surface.install('pi', ['global'], { ...f.opts, force: true });
      assert.equal(forced[0]!.action, 'updated');
      assert.notEqual(readFileSync(f.piGlobal, 'utf8'), edited);
    });

    test('bundle uninstall removes a byte-exact prior artifact recorded by receipt', () => {
      const f = fixture();
      const path = seedBundle(f.globalDir, staleAdapter);
      const out = surface.uninstall('opencode', ['global'], f.opts);
      assert.equal(out[0]!.action, 'removed');
      assert.ok(!existsSync(path));
      assert.ok(!existsSync(bundleReceiptPath(f.globalDir)));
    });

    test('bundle uninstall refuses receipt-divergent bytes even when the sentinel remains', () => {
      const f = fixture();
      const edited = `${staleAdapter}// user edit\n`;
      const path = seedBundle(f.globalDir, staleAdapter);
      writeFileSync(path, edited);
      const out = surface.uninstall('opencode', ['global'], f.opts);
      assert.equal(out[0]!.action, 'refused');
      assert.equal(readFileSync(path, 'utf8'), edited);
    });

    test(
      'file uninstall removes a byte-exact prior artifact recorded by receipt',
      linuxOnly,
      () => {
        const f = fixture();
        mkdirSync(dirname(f.piGlobal), { recursive: true });
        writeFileSync(f.piGlobal, staleAdapter);
        ensureReceipt(fileReceiptPath(f.piGlobal), [{ name: 'file', content: staleAdapter }]);
        const out = surface.uninstall('pi', ['global'], f.opts);
        assert.equal(out[0]!.action, 'removed');
        assert.ok(!existsSync(f.piGlobal));
        assert.ok(!existsSync(fileReceiptPath(f.piGlobal)));
      }
    );
  });
}
