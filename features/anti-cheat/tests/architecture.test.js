"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const root = path.resolve(__dirname, "../../..");
const mappings = require("./fixtures/compatibility-paths.json");
function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(path.join(directory, entry.name)) : entry.name.endsWith(".js") ? [path.join(directory, entry.name)] : []);
}
function imports(file) {
  return [...fs.readFileSync(file, "utf8").matchAll(/require\(["']([^"']+)["']\)/g)].map(match => match[1]);
}

test("Domain rules, feature extraction and scoring remain independent of persistence and app services", () => {
  for (const folder of ["domain", "rules", "features", "scoring", "config"]) {
    for (const file of files(path.join(root, "features/anti-cheat", folder))) {
      for (const dependency of imports(file)) {
        assert.ok(dependency.startsWith(".") || dependency === "node:crypto", file + " imports " + dependency);
        if (dependency.startsWith(".")) {
          const relative = path.relative(path.join(root, "features/anti-cheat"), require.resolve(path.resolve(path.dirname(file), dependency)));
          assert.match(relative, /^(domain|rules|features|scoring|config)\//, file + " imports " + dependency);
        }
      }
    }
  }
});

test("Old service paths and public feature entries share the same singleton exports", () => {
  for (const [old, entry] of Object.entries(mappings)) {
    assert.strictEqual(require(path.join(root, old)), require(path.join(root, entry.public)), old);
    assert.deepEqual(Object.keys(require(path.join(root, entry.public))).sort(), entry.exports, old + " exports");
  }
  assert.strictEqual(require(path.join(root, "services/adminArenaV2Service")).reviewNormalRecordIntegrity, require("../normalRecordReview").reviewNormalRecordIntegrity);
});

test("Application callers use feature public entries and no migrated legacy service imports", () => {
  const legacy = new Set(Object.keys(mappings).map(file => path.join(root, file)));
  for (const folder of ["controllers", "routes", "middleware", "services", "features"]) {
    for (const file of files(path.join(root, folder))) {
      if (legacy.has(file) || file.includes(path.sep + "tests" + path.sep)) continue;
      for (const dependency of imports(file).filter(value => value.startsWith("."))) {
        const resolved = require.resolve(path.resolve(path.dirname(file), dependency));
        assert.ok(!legacy.has(resolved), file + " imports a legacy adapter: " + dependency);
        if (resolved.includes(path.sep + "features" + path.sep)) {
          const target = path.relative(path.join(root, "features"), resolved).split(path.sep);
          const own = path.relative(path.join(root, "features"), file).split(path.sep)[0];
          if (own !== target[0]) assert.equal(target.length, 2, file + " imports a private feature implementation: " + dependency);
        }
      }
    }
  }
});
