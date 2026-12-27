import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from '../lib/util.js';
import { requireUncached } from './_utils/requireUncached.mjs';

async function fixture(t, mappings, source, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'config-error-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env = { NODE_CONFIG_DIR: dir, TEST_PORT: '', TEST_OVERRIDE: 'custom', ...env };
  if (source) {
    writeFileSync(join(dir, 'default.js'), source);
  } else {
    writeFileSync(join(dir, 'default.json'), JSON.stringify({
      db: { fallback: 'localhost' },
      cache: { active: true }
    }));
  }
  writeFileSync(join(dir, 'custom-environment-variables.json'), JSON.stringify(mappings));
  return requireUncached('lib/config.mjs');
}

function expectMissing(config, key, variable) {
  assert.equal(config.has(key), false);
  assert.throws(() => config.get(key), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'ConfigError');
    assert.ok(error instanceof ConfigError);
    assert.equal(error.message, `Configuration property "${key}" is not defined`);
    assert.equal(error.environmentVariable, variable);
    assert.equal(Object.keys(error).includes('environmentVariable'), false);
    return true;
  });
}

describe('config.get diagnostics', () => {
  const original = process.env;
  afterEach(() => { process.env = original; });

  it('identifies plain and formatted mappings without requiring optional overrides', async (t) => {
    const config = await fixture(t, {
      db: {
        host: 'TEST_HOST',
        port: { __name: 'TEST_PORT', __format: 'number' },
        fallback: 'TEST_FALLBACK',
        override: 'TEST_OVERRIDE'
      }
    });
    assert.equal(config.get('db.fallback'), 'localhost');
    assert.equal(config.get('db.override'), 'custom');
    expectMissing(config, 'db.host', 'TEST_HOST');
    expectMissing(config, 'db.port', 'TEST_PORT');
    expectMissing(config, 'db.typo', undefined);
    expectMissing(config, 'db.port.__format', undefined);
    expectMissing(config, ['db', 'port'], 'TEST_PORT');
    assert.deepEqual(Object.keys(config.db).sort(), ['fallback', 'override']);
  });

  it('resolves the mapping from the calling sub-object after freezing', async (t) => {
    const config = await fixture(t, {
      host: 'ROOT_HOST',
      db: { host: 'DB_HOST' },
      cache: { host: 'CACHE_HOST' }
    });
    const db = config.get('db');
    expectMissing(config, 'host', 'ROOT_HOST');
    expectMissing(db, 'host', 'DB_HOST');
    expectMissing(config.cache, 'host', 'CACHE_HOST');
  });

  it('keeps names local to a load and its module defaults', async (t) => {
    const config = await fixture(t, {
      db: { host: 'DB_HOST' },
      plugin: { storage: { host: 'PLUGIN_HOST' } }
    });
    const copy = config.util.withModuleDefaults('plugin.storage', { active: true });
    const other = await fixture(t, { db: { host: 'OTHER_HOST' } });

    expectMissing(other, 'db.host', 'OTHER_HOST');
    expectMissing(config, 'db.host', 'DB_HOST');
    expectMissing(copy, 'db.host', 'DB_HOST');
    expectMissing(copy.plugin.storage, 'host', 'PLUGIN_HOST');
    assert.equal(config.has('plugin.storage'), false);
  });

  it('keeps literal dots in keys distinct from nested paths', async (t) => {
    const config = await fixture(t, {
      'db.host': 'LITERAL_HOST',
      db: { host: 'NESTED_HOST' }
    });
    expectMissing(config, ['db.host'], 'LITERAL_HOST');
    expectMissing(config, 'db.host', 'NESTED_HOST');
  });

  it('still loads sibling mappings when a formatted override is absent or empty', async (t) => {
    const config = await fixture(t, {
      service: { __name: 'OPTIONAL', __format: 'json', host: 'TEST_OVERRIDE', port: 'PORT' },
      cache: { __name: 'TEST_PORT', __format: 'json', nested: { host: 'TEST_OVERRIDE' } },
      db: { __name: 'TEST_JSON', __format: 'json', host: 'TEST_OVERRIDE' }
    }, undefined, { TEST_JSON: '"from JSON"', json: 'not a variable' });
    assert.equal(config.get('service.host'), 'custom');
    assert.equal(config.get('cache.nested.host'), 'custom');
    assert.equal(config.get('db'), 'from JSON');
    expectMissing(config.service, 'port', 'PORT');
    expectMissing(config, 'service.__name', undefined);
    expectMissing(config, 'service.__format', undefined);
  });

  it('distinguishes aliases of a shared object in a JavaScript config', async (t) => {
    const config = await fixture(t, {
      services: { a: { host: 'A_HOST' }, b: { host: 'B_HOST' } }
    }, 'const shared = { active: true }; module.exports = { services: { a: shared, b: shared } };');
    const shared = config.services.b;
    assert.equal(shared, config.services.a);
    expectMissing(shared, 'host', undefined);
    expectMissing(config.services.a, 'host', 'A_HOST');
    expectMissing(config.services.b, 'host', 'B_HOST');
    expectMissing(config, 'services.b.host', 'B_HOST');
  });

  it('keeps the mapping for a reference captured before the first get', async (t) => {
    const config = await fixture(t, { db: { host: 'DB_HOST' } });
    const db = config.db;
    assert.equal(config.get('db.fallback'), 'localhost');
    assert.notEqual(db, config.db);
    expectMissing(db, 'host', 'DB_HOST');
  });

  for (const action of ['delete', 'replace']) {
    it(`drops stale mappings when mutations ${action} the original location`, async (t) => {
      const config = await fixture(t, { services: { a: { host: 'A_HOST' } } },
        'module.exports = { services: { a: { active: true } } };',
        { ALLOW_CONFIG_MUTATIONS: 'true' });
      const sub = config.services.a;
      expectMissing(sub, 'host', 'A_HOST');
      config.services.b = sub;
      if (action === 'delete') delete config.services.a;
      else config.services.a = { active: false };
      expectMissing(config, 'services.b.host', undefined);
      expectMissing(sub, 'host', undefined);
    });
  }

  it('handles repeated sharing without guessing a path for a nested leaf', async (t) => {
    const path = ['tree', ...Array(13).fill('a')];
    const mappings = path.reduceRight((child, key) => ({ [key]: child }), { host: 'TREE_HOST' });
    const config = await fixture(t, mappings, `
      let child = { active: true };
      for (let i = 0; i < 13; i++) child = { a: child, b: child };
      module.exports = { tree: child };
    `, { ALLOW_CONFIG_MUTATIONS: 'true' });
    assert.equal(config.tree.a, config.tree.b);
    expectMissing(config, path.concat('host'), 'TREE_HOST');
    expectMissing(config.get(path), 'host', undefined);
  });

  it('checks live aliases of a parent when looking up a nested path', async (t) => {
    const config = await fixture(t, {
      services: { a: { db: { host: 'A_HOST' } }, b: { db: { host: 'B_HOST' } } }
    }, 'const parent = { db: { active: true } }; module.exports = { services: { a: parent, b: parent } };',
    { ALLOW_CONFIG_MUTATIONS: 'true' });
    assert.equal(config.services.a, config.services.b);
    const db = config.services.b.db;
    expectMissing(db, 'host', undefined);
    delete config.services.a;
    expectMissing(db, 'host', 'B_HOST');
    delete config.services.b;
    expectMissing(db, 'host', undefined);
  });

  it('ignores a detached branch even if it still points to the same child', async (t) => {
    const config = await fixture(t, {
      services: { a: { db: { host: 'A_HOST' } }, b: { db: { host: 'B_HOST' } } }
    }, `const db = { active: true };
      module.exports = { services: { a: { db }, b: { db } } };`,
    { ALLOW_CONFIG_MUTATIONS: 'true' });
    const a = config.services.a;
    const db = config.services.b.db;
    assert.equal(a.db, db);
    expectMissing(db, 'host', undefined);
    delete config.services.a;
    expectMissing(db, 'host', 'B_HOST');
    assert.equal(a.db, db);
    delete config.services.b;
    expectMissing(db, 'host', undefined);
  });

  it('does not invoke a replacement getter to diagnose a missing key', async (t) => {
    const config = await fixture(t, { db: { host: 'DB_HOST' } }, undefined,
      { ALLOW_CONFIG_MUTATIONS: 'true' });
    const db = config.db;
    let calls = 0;
    Object.defineProperty(config, 'db', { get() {
      calls++;
      throw new Error('replaced');
    } });
    expectMissing(db, 'host', undefined);
    assert.equal(calls, 0);
    assert.throws(() => config.get('db.host'), /replaced/);
  });

  it('distinguishes unrelated cycles from additional paths through a cycle', async (t) => {
    const config = await fixture(t, { db: { host: 'DB_HOST' } },
      'module.exports = { db: { active: true } };', { ALLOW_CONFIG_MUTATIONS: 'true' });
    config.other = {};
    config.other.self = config.other;
    expectMissing(config.db, 'host', 'DB_HOST');
    config.other.db = config.db;
    expectMissing(config.db, 'host', undefined);
    delete config.other.db;
    expectMissing(config.db, 'host', 'DB_HOST');
  });

  it('checks mutable children even when their parent is frozen', async (t) => {
    const config = await fixture(t, { db: { host: 'DB_HOST' } },
      'module.exports = { db: { active: true } };', { ALLOW_CONFIG_MUTATIONS: 'true' });
    const links = [];
    config.other = Object.freeze({ links });
    expectMissing(config.db, 'host', 'DB_HOST');
    links.push(config.db);
    expectMissing(config.db, 'host', undefined);
    links.pop();
    expectMissing(config.db, 'host', 'DB_HOST');
  });

  it('reuses fixed keys but rechecks replaceable and hidden properties', async (t) => {
    const config = await fixture(t, { db: { host: 'DB_HOST' } },
      'module.exports = { db: { active: true } };', { ALLOW_CONFIG_MUTATIONS: 'true' });
    const other = { value: 0 };
    Object.defineProperty(other, 'hidden', { configurable: true, value: config.db });
    let scans = 0;
    config.other = new Proxy(Object.preventExtensions(other), {
      ownKeys(target) { scans++; return Reflect.ownKeys(target); }
    });
    expectMissing(config.db, 'host', 'DB_HOST');
    other.value = config.db;
    expectMissing(config.db, 'host', undefined);
    other.value = 0;
    expectMissing(config.db, 'host', 'DB_HOST');
    Object.defineProperty(other, 'hidden', { enumerable: true });
    expectMissing(config.db, 'host', undefined);
    assert.equal(scans, 1);
  });

  it('recognizes aliases created at runtime and follows a relocated object', async (t) => {
    const config = await fixture(t, {
      services: { a: { host: 'A_HOST' }, b: { host: 'B_HOST' } }
    }, 'module.exports = { services: { a: { active: true } } };',
    { ALLOW_CONFIG_MUTATIONS: 'true' });
    const sub = config.services.a;
    expectMissing(sub, 'host', 'A_HOST');
    config.services.b = sub;
    expectMissing(config.services.b, 'host', undefined);
    expectMissing(config, 'services.b.host', 'B_HOST');
    delete config.services.a;
    expectMissing(sub, 'host', 'B_HOST');
    config.other = { nested: sub };
    expectMissing(sub, 'host', undefined);
    config.other = [sub];
    expectMissing(config.other[0], 'host', undefined);
    delete config.other;
    expectMissing(sub, 'host', 'B_HOST');
  });

  it('keeps mutable aliases shared and only suggests a name for unambiguous paths', async (t) => {
    const config = await fixture(t, {
      services: { a: { host: 'A_HOST' }, b: { host: 'B_HOST' } }
    }, 'const shared = { active: true }; module.exports = { services: { a: shared, b: shared } };',
    { ALLOW_CONFIG_MUTATIONS: 'true' });
    expectMissing(config, 'services.a.host', 'A_HOST');
    expectMissing(config, 'services.b.host', 'B_HOST');
    expectMissing(config.services.b, 'host', undefined);
    config.services.b.active = false;
    assert.equal(config.services.a.active, false);
  });
});
