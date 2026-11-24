import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadStudioProviderKeys } from "../studio-secrets.mjs";
import { loadSupabaseConfig } from "../supabase-sync.mjs";

test("the managed file supplies Supabase and the retired file can only supply providers", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proving-ground-credentials-"));
  const archive = path.join(root, "retired.js");
  const env = ["PG_SUPABASE_URL", "PG_SUPABASE_KEY", "PG_LEGACY_PROVIDER_FILE", "GOOGLE_API_KEY"];
  const saved = new Map(env.map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.PG_SUPABASE_URL = "https://supabase.example.com";
  process.env.PG_SUPABASE_KEY = "old-test-fixture";
  process.env.PG_LEGACY_PROVIDER_FILE = archive;
  delete process.env.GOOGLE_API_KEY;
  fs.writeFileSync(archive, 'PG_SUPABASE_KEY="retired-test-fixture"\nGOOGLE_API_KEY="legacy-provider-fixture"\n', { mode: 0o600 });
  fs.writeFileSync(path.join(root, ".env.local"), 'PG_SUPABASE_URL="https://example.test"\nPG_SUPABASE_KEY="managed-test-fixture"\n', { mode: 0o600 });

  loadStudioProviderKeys(root);
  assert.equal(process.env.GOOGLE_API_KEY, "legacy-provider-fixture");
  assert.deepEqual(loadSupabaseConfig(root), { base: "https://example.test/rest/v1", key: "managed-test-fixture" });
});
