// Disposable local Postgres databases only: never load .env or the production pool.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const schema = readFileSync(join(__dirname, "../sql/schema.sql"), "utf8");
const migration = readFileSync(join(__dirname, "../sql/migrations/008_users_security.sql"), "utf8");

async function asRole(pg, role, action) {
  // All role names come from the fixed fixtures below.
  await pg.exec(`SET ROLE ${role}`);
  try {
    return await action();
  } finally {
    await pg.exec("RESET ROLE");
  }
}

async function setup(pg, withClientRoles) {
  await pg.exec(`
    CREATE ROLE express_owner NOLOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE express_backend NOLOGIN NOSUPERUSER BYPASSRLS;
    CREATE ROLE public_client NOLOGIN NOSUPERUSER NOBYPASSRLS;
    GRANT USAGE, CREATE ON SCHEMA public TO express_owner;
    GRANT USAGE ON SCHEMA public TO express_backend, public_client;
    ALTER DEFAULT PRIVILEGES FOR ROLE express_owner IN SCHEMA public
      GRANT ALL ON TABLES TO PUBLIC;
  `);
  if (withClientRoles) {
    await pg.exec(`
      CREATE ROLE anon NOLOGIN NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOBYPASSRLS;
      GRANT USAGE ON SCHEMA public TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES FOR ROLE express_owner IN SCHEMA public
        GRANT ALL ON TABLES TO anon, authenticated;
    `);
  }
  await asRole(pg, "express_owner", () => pg.exec(schema));
  await asRole(pg, "express_owner", () => pg.exec(`
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.users TO express_backend;
    GRANT USAGE, SELECT ON SEQUENCE public.users_id_seq TO express_backend;
    INSERT INTO public.users (email, password_hash, name, verified, verify_code) VALUES
      ('pending@drexel.edu', 'synthetic-pending-hash', 'Pending student', false, 'legacy-code'),
      ('verified@drexel.edu', 'synthetic-verified-hash', 'Verified student', true, NULL);
  `));
}

async function assertProtected(pg, withClientRoles) {
  const security = await pg.query(`
    SELECT relrowsecurity AS rls, relforcerowsecurity AS forced,
      pg_get_userbyid(relowner) AS owner
    FROM pg_class WHERE oid = 'public.users'::regclass
  `);
  assert.deepEqual(security.rows, [{ rls: true, forced: false, owner: "express_owner" }]);

  const roles = withClientRoles ? ["public_client", "anon", "authenticated"] : ["public_client"];
  for (const role of roles) {
    const privileges = await pg.query(`
      SELECT has_table_privilege($1, 'public.users',
        'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS allowed
    `, [role]);
    assert.equal(privileges.rows[0].allowed, false, role + " must have no table privileges");
    await asRole(pg, role, async () => {
      for (const statement of [
        "SELECT email, password_hash, verified FROM public.users",
        "UPDATE public.users SET verified = true WHERE email = 'pending@drexel.edu'",
        "INSERT INTO public.users (id, email, password_hash) VALUES (99, 'blocked@drexel.edu', 'synthetic')",
        "DELETE FROM public.users",
        "TRUNCATE public.users",
      ]) {
        await assert.rejects(pg.query(statement), { code: "42501" }, role + ": " + statement);
      }
    });
  }
}

async function assertTrustedAccess(pg) {
  // Exercise both supported backend configurations, without using a superuser.
  for (const role of ["express_owner", "express_backend"]) {
    await asRole(pg, role, async () => {
      assert.equal((await pg.query("SELECT * FROM public.users")).rows.length, 2);
      const created = await pg.query(`
        INSERT INTO public.users (email, password_hash)
        VALUES ($1, 'synthetic-backend-hash') RETURNING id, verified
      `, [role + "@drexel.edu"]);
      assert.equal(created.rows[0].verified, false);
      const updated = await pg.query(`
        UPDATE public.users SET verified = true, password_hash = 'synthetic-updated-hash'
        WHERE id = $1 RETURNING verified, password_hash
      `, [created.rows[0].id]);
      assert.deepEqual(updated.rows, [{ verified: true, password_hash: "synthetic-updated-hash" }]);
      await pg.query("DELETE FROM public.users WHERE id = $1", [created.rows[0].id]);
    });
  }
}

for (const withClientRoles of [false, true]) {
  const context = withClientRoles ? "with Supabase client roles" : "without Supabase client roles";

  test("users migration preserves rows and trusted access, runs twice " + context, async () => {
    const pg = new PGlite();
    try {
      await setup(pg, withClientRoles);
      // Reproduce the legacy exposure, including inherited PUBLIC privileges.
      await asRole(pg, "express_owner", () => pg.exec(`
        ALTER TABLE public.users DISABLE ROW LEVEL SECURITY;
        GRANT ALL ON public.users TO PUBLIC;
        ${withClientRoles ? "GRANT ALL ON public.users TO anon, authenticated;" : ""}
      `));
      const before = (await pg.query("SELECT * FROM public.users ORDER BY id")).rows;
      await asRole(pg, "public_client", async () => {
        assert.deepEqual((await pg.query("SELECT * FROM public.users ORDER BY id")).rows, before);
      });

      for (let run = 0; run < 2; run++) {
        await asRole(pg, "express_owner", () => pg.exec(migration));
        await assertProtected(pg, withClientRoles);
        await assertTrustedAccess(pg);
        assert.deepEqual((await pg.query("SELECT * FROM public.users ORDER BY id")).rows, before);
      }
    } finally {
      await pg.close();
    }
  });

  test("fresh schema protects users and repeats safely " + context, async () => {
    const pg = new PGlite();
    try {
      await setup(pg, withClientRoles);
      await assertProtected(pg, withClientRoles);
      // Simulate Supabase default grants before reapplying the fresh-install SQL.
      await asRole(pg, "express_owner", () => pg.exec(`
        GRANT ALL ON public.users TO PUBLIC;
        ${withClientRoles ? "GRANT ALL ON public.users TO anon, authenticated;" : ""}
      `));
      await asRole(pg, "express_owner", () => pg.exec(schema));
      await assertProtected(pg, withClientRoles);
      await assertTrustedAccess(pg);

      // RLS still denies rows if a client table grant is accidentally restored.
      await asRole(pg, "express_owner", () => pg.exec("GRANT SELECT, UPDATE ON public.users TO public_client"));
      await asRole(pg, "public_client", async () => {
        assert.deepEqual((await pg.query("SELECT * FROM public.users")).rows, []);
        assert.deepEqual((await pg.query("UPDATE public.users SET verified = true RETURNING id")).rows, []);
      });
      assert.equal((await pg.query("SELECT verified FROM public.users WHERE email = 'pending@drexel.edu'")).rows[0].verified, false);
    } finally {
      await pg.close();
    }
  });
}
