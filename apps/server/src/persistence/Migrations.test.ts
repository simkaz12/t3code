import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import {
  BUILD_MIGRATION_HEAD,
  checkDatabaseFile,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import { ensureUnifiedPushSchema } from "./reconcileForkMigrationIds.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

const subscriptionRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT * FROM unified_push_subscriptions ORDER BY session_id`;
});

describe("runMigrations", () => {
  it.effect("keeps upstream's recorded 134 when upgrading past it", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 134 });

      yield* runMigrations();

      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps a 134 recorded under any other name", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (134, 'OtherMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "134_RefreshLinkLabelSearchText (recorded: OtherMigration)");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

const forkSchemaObjects = ["revoke_unified_push_subscription", "unified_push_subscriptions"];

const recordForkRow = (id: number, name = "UnifiedPushSubscriptions") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
  });

const insertSubscription = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
    VALUES (
      'session-1', 'mobile', '[]', 'bearer-access-token',
      '2026-12-01T00:00:00.000Z', '2027-12-01T00:00:00.000Z'
    )
  `;
  yield* sql`
    INSERT INTO unified_push_subscriptions (
      session_id, revision, endpoint, p256dh, auth, preferences, registered_at
    )
    VALUES ('session-1', 'r1', 'https://push.example/1', 'key', 'secret', '{}', 1)
  `;
});

const forkRow = (id: number) =>
  Effect.gen(function* () {
    yield* ensureUnifiedPushSchema();
    yield* insertSubscription;
    yield* recordForkRow(id);
  });

const forkHistories = [
  { name: "a fresh database", seed: undefined, subscriptions: 0 },
  {
    name: "an upstream-only database ending at 135",
    seed: runMigrations({ toMigrationInclusive: 135 }),
    subscriptions: 0,
  },
  {
    name: "an upstream-only database at upstream's newest id",
    seed: runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD }),
    subscriptions: 0,
  },
  {
    name: "a fork row recorded at 134",
    seed: runMigrations({ toMigrationInclusive: 133 }).pipe(Effect.andThen(forkRow(134))),
    subscriptions: 1,
  },
  {
    name: "a fork row recorded at 136 after upstream 134 and 135",
    seed: runMigrations({ toMigrationInclusive: 135 }).pipe(Effect.andThen(forkRow(136))),
    subscriptions: 1,
  },
];

const refusedForkHistories = [
  {
    name: "an unknown name at 134",
    seed: runMigrations({ toMigrationInclusive: 133 }).pipe(
      Effect.andThen(recordForkRow(134, "OtherMigration")),
    ),
    skipped: "134_RefreshLinkLabelSearchText (recorded: OtherMigration)",
  },
  {
    name: "an unknown name at 136",
    seed: runMigrations({ toMigrationInclusive: 135 }).pipe(
      Effect.andThen(recordForkRow(136, "OtherMigration")),
    ),
    skipped: "136_DropUnusedNodeAndTurnItemIndexes (recorded: OtherMigration)",
  },
  {
    name: "the fork name at 135",
    seed: runMigrations({ toMigrationInclusive: 134 }).pipe(
      Effect.andThen(recordForkRow(135, "UnifiedPushSubscriptions")),
    ),
    skipped: "135_ScheduledTaskGateScript (recorded: UnifiedPushSubscriptions)",
  },
];

const inspectDatabase = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const objects = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE name IN ('unified_push_subscriptions', 'revoke_unified_push_subscription')
      ORDER BY name
    `;
    return {
      ledger: yield* history,
      objects: objects.map((row) => row.name),
      subscriptions:
        objects.length === 2 ? yield* subscriptionRows : ([] as ReadonlyArray<unknown>),
    };
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

const startUp = (dbPath: string) =>
  Effect.void.pipe(
    Effect.provide(SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer))),
  );

const seedDatabase = <A, E>(dbPath: string, seed: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  seed.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

describe("the fork's UnifiedPush schema", () => {
  it.effect.each(forkHistories)(
    "is created after upstream's migrations on startup from $name",
    ({ seed, subscriptions }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-schema-" }),
          "state.sqlite",
        );
        let seeded: Effect.Success<ReturnType<typeof inspectDatabase>> | undefined;
        if (seed !== undefined) {
          yield* seedDatabase(dbPath, seed);
          const bytes = yield* fs.readFile(dbPath);
          seeded = yield* inspectDatabase(dbPath);
          yield* checkDatabaseFile(dbPath);
          assert.deepStrictEqual(yield* fs.readFile(dbPath), bytes);
        }

        yield* startUp(dbPath);

        const started = yield* inspectDatabase(dbPath);
        assert.deepStrictEqual(started.ledger, migrationManifest);
        assert.deepStrictEqual(started.objects, forkSchemaObjects);
        assert.strictEqual(started.subscriptions.length, subscriptions);
        if (seeded !== undefined && subscriptions > 0) {
          assert.deepStrictEqual(started.subscriptions, seeded.subscriptions);
        }

        yield* startUp(dbPath);
        assert.deepStrictEqual(yield* inspectDatabase(dbPath), started);
        yield* checkDatabaseFile(dbPath);
        assert.deepStrictEqual(
          yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
          [],
        );
        assert.deepStrictEqual(yield* inspectDatabase(dbPath), started);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("adds the thread asks table on startup to a database already at the head", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dbPath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-schema-" }),
        "state.sqlite",
      );
      const onDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      const threadAskSchema = onDatabase(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql`
            SELECT name, sql FROM sqlite_master WHERE tbl_name = 'thread_asks' ORDER BY name
          `;
        }),
      );

      yield* onDatabase(runMigrations());
      const created = yield* threadAskSchema;
      assert.includeMembers(
        created.map((row) => row.name),
        ["thread_asks", "thread_asks_asked"],
      );
      assert.deepStrictEqual(yield* onDatabase(runMigrations()), []);
      assert.deepStrictEqual(yield* threadAskSchema, created);

      yield* onDatabase(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE thread_asks`;
        }),
      );
      yield* startUp(dbPath);
      assert.deepStrictEqual(yield* threadAskSchema, created);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("runs the upstream migrations a fork row at 136 had hidden", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      yield* forkRow(136);

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 136),
      );

      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* sql`SELECT session_id FROM unified_push_subscriptions`, [
        { session_id: "session-1" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(refusedForkHistories)(
    "still refuses $name, at startup and in the database file check",
    ({ seed, skipped }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-schema-" }),
          "state.sqlite",
        );
        yield* seedDatabase(dbPath, seed);
        const before = yield* inspectDatabase(dbPath);

        const checked = yield* Effect.exit(checkDatabaseFile(dbPath));
        const started = yield* Effect.exit(startUp(dbPath));

        assert.isTrue(Exit.isFailure(checked));
        assert.include(String(checked), skipped);
        assert.isTrue(Exit.isFailure(started));
        assert.include(String(started), skipped);
        assert.deepStrictEqual(yield* inspectDatabase(dbPath), before);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
