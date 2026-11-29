import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  upsertChunkWithResilience,
  planCategorySync,
  planEntitySync,
} from './syncEngine';
import type { Category } from '../types';

describe('syncEngine', () => {
  it('strips multiple missing columns across repeated retries alongside onConflict fallback', async () => {
    const unsupported = new Set<string>();
    const attempts: Array<{ conflict: string; keys: string[] }> = [];

    await upsertChunkWithResilience({
      table: 'categories',
      rows: [
        {
          id: 'cat-1',
          user_id: 'u-1',
          name: 'Kopi',
          icon: 'Coffee',
          color: '#10b981',
          type: 'expense',
          budget_limit: 0,
          is_default: false,
          order_index: 3,
          created_at: '2026-11-29T00:00:00Z',
        },
      ],
      unsupportedColumns: unsupported,
      executeUpsert: async (_table, rows, onConflict) => {
        const keys = Object.keys(rows[0] || {});
        attempts.push({ conflict: onConflict, keys });

        if (onConflict === 'id,user_id') {
          return {
            error: {
              code: '42P10',
              message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification',
            },
          };
        }
        if (keys.includes('type')) {
          return {
            error: {
              code: 'PGRST204',
              message: "Could not find the 'type' column of 'categories' in the schema cache",
            },
          };
        }
        if (keys.includes('order_index')) {
          return {
            error: {
              code: 'PGRST204',
              message: "Could not find the 'order_index' column of 'categories' in the schema cache",
            },
          };
        }
        return { error: null };
      },
    });

    assert.equal(attempts.length, 4);
    assert.equal(attempts[0].conflict, 'id,user_id');
    assert.equal(attempts[3].conflict, 'id');
    assert.ok(!attempts[3].keys.includes('type'));
    assert.ok(!attempts[3].keys.includes('order_index'));
    assert.ok(unsupported.has('categories.type'));
    assert.ok(unsupported.has('categories.order_index'));
  });

  it('isolates 42501 RLS collisions on legacy default rows so custom categories still sync', async () => {
    const upsertedCustomIds: string[] = [];

    await upsertChunkWithResilience({
      table: 'categories',
      rows: [
        { id: 'cat-food', user_id: 'u-1', name: 'Makanan', is_default: true },
        { id: 'cat-pc-kopi', user_id: 'u-1', name: 'Kopi', is_default: false },
      ],
      unsupportedColumns: new Set<string>(),
      executeUpsert: async (_table, rows) => {
        if (rows.some((r) => r.id === 'cat-food')) {
          return {
            error: {
              code: '42501',
              message: 'new row violates row-level security policy for table "categories"',
            },
          };
        }
        rows.forEach((r) => upsertedCustomIds.push(r.id));
        return { error: null };
      },
    });

    assert.deepEqual(upsertedCustomIds, ['cat-pc-kopi']);
  });

  it('deletes locally instead of resurrecting categories deleted on another device', () => {
    const localCats: Category[] = [
      { id: 'cat-food', name: 'Makanan', icon: 'Utensils', color: '#f97316', type: 'expense', isDefault: true, createdAt: '2026-11-01T00:00:00Z' },
      { id: 'cat-deleted-on-pc', name: 'Hobi Lama', icon: 'Tag', color: '#64748b', type: 'expense', createdAt: '2026-11-01T00:00:00Z' },
      { id: 'cat-new-offline-hp', name: 'Parkir HP', icon: 'Car', color: '#0ea5e9', type: 'expense', createdAt: '2026-11-29T00:00:00Z' },
    ];
    const cloudCats = [
      { id: 'cat-food', name: 'Makanan', type: 'expense' },
      { id: 'cat-pc-added', name: 'Kopi PC', type: 'expense' },
    ];

    const plan = planCategorySync({
      localCats,
      cloudCats,
      deletedIds: new Set<string>(),
      knownSyncedIds: new Set<string>(['cat-food', 'cat-deleted-on-pc']),
      referencedCategoryIds: new Set<string>(['cat-food', 'cat-deleted-on-pc']),
      stockDefaultIds: new Set<string>(['cat-food', 'cat-others']),
    });

    assert.deepEqual(
      plan.localIdsToDelete,
      ['cat-deleted-on-pc'],
      'category previously synced on PC and now missing from cloud should be deleted on HP'
    );
    assert.deepEqual(
      plan.categoriesToUpload.map((c) => c.id),
      ['cat-new-offline-hp'],
      'only genuinely new offline categories should upload to cloud'
    );
  });

  it('does not resurrect deleted stock defaults when logging into a fresh phone with existing cloud categories', () => {
    const localCats: Category[] = [
      { id: 'cat-food', name: 'Makanan', icon: 'Utensils', color: '#f97316', type: 'expense', isDefault: true, createdAt: '2026-11-29T00:00:00Z' },
      { id: 'cat-entertainment', name: 'Hiburan', icon: 'Gamepad2', color: '#a855f7', type: 'expense', isDefault: true, createdAt: '2026-11-29T00:00:00Z' },
    ];
    const cloudCats = [
      { id: 'cat-food', name: 'Makanan', type: 'expense' },
    ];

    const plan = planCategorySync({
      localCats,
      cloudCats,
      deletedIds: new Set<string>(),
      knownSyncedIds: new Set<string>(), // brand new phone
      referencedCategoryIds: new Set<string>(),
      stockDefaultIds: new Set<string>(['cat-food', 'cat-entertainment']),
    });

    assert.deepEqual(plan.categoriesToUpload, []);
    assert.deepEqual(plan.localIdsToDelete, ['cat-entertainment']);
  });

  it('prevents resurrection of deleted transactions/budgets/recurring on second device', () => {
    const plan = planEntitySync({
      localItems: [{ id: 'tx-deleted-on-pc' }, { id: 'tx-offline-hp' }, { id: 'tx-shared' }],
      cloudIds: new Set<string>(['tx-shared']),
      deletedIds: new Set<string>(),
      knownSyncedIds: new Set<string>(['tx-shared', 'tx-deleted-on-pc']),
    });

    assert.deepEqual(plan.localIdsToDelete, ['tx-deleted-on-pc']);
    assert.deepEqual(plan.itemsToUpload.map((x) => x.id), ['tx-offline-hp']);
  });
});
