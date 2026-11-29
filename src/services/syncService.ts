// src/services/syncService.ts
import { supabase, isSupabaseConfigured } from './supabaseClient';
import {
  db,
  DEFAULT_CATEGORIES,
  DEFAULT_INCOME_CATEGORIES,
  initializeDefaultData,
} from '../db/database';
import type { Category, Transaction, Budget, RecurringExpense } from '../types';
import {
  mapCloudCategoryToLocal,
  mapCloudTransactionToLocal,
  findSameTypeCategoryMatch,
  mapLocalCategoryToCloudPayload,
  mapLocalTransactionToCloudPayload,
} from './syncMappers';
import {
  upsertChunkWithResilience,
  sanitizeRows,
  planCategorySync,
  planEntitySync,
} from './syncEngine';
import { getCategoryType, getTransactionType } from '../utils/transactionHelpers';

type SyncTable = 'categories' | 'transactions' | 'budgets' | 'recurring_expenses';

let ongoingSync: Promise<{ success: boolean; error?: string }> | null = null;
let ongoingSyncUserId: string | null = null;
let pendingResyncUserId: string | null = null;

const DELETED_CATS_KEY = 'duit_deleted_category_ids';
const DELETED_TXS_KEY = 'duit_deleted_transaction_ids';
const UNSUPPORTED_COLS_KEY = 'duit_unsupported_columns';
const SYNCED_IDS_PREFIX = 'duit_synced_ids_';
const PENDING_DELETES_PREFIX = 'duit_pending_deletes_';

const STOCK_DEFAULT_CATEGORY_IDS = new Set<string>([
  ...DEFAULT_CATEGORIES.map((c) => c.id),
  ...DEFAULT_INCOME_CATEGORIES.map((c) => c.id),
]);

// Simpan cache kolom tidak didukung di memori sesi agar otomatis pulih saat skema Supabase di-update
const sessionUnsupportedColumns = new Set<string>();
try {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(UNSUPPORTED_COLS_KEY);
  }
} catch {
  // Ignore storage restrictions
}

function readIdSet(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch {
    return new Set();
  }
}

function writeIdSet(key: string, set: Set<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify(Array.from(set)));
  } catch (e) {
    console.warn(`[SyncService] Failed to persist ${key}:`, e);
  }
}

function readPerTableMap(storageKey: string): Record<SyncTable, string[]> {
  const empty: Record<SyncTable, string[]> = {
    categories: [],
    transactions: [],
    budgets: [],
    recurring_expenses: [],
  };
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    return {
      categories: Array.isArray(parsed?.categories) ? parsed.categories : [],
      transactions: Array.isArray(parsed?.transactions) ? parsed.transactions : [],
      budgets: Array.isArray(parsed?.budgets) ? parsed.budgets : [],
      recurring_expenses: Array.isArray(parsed?.recurring_expenses) ? parsed.recurring_expenses : [],
    };
  } catch {
    return empty;
  }
}

function writePerTableMap(storageKey: string, map: Record<SyncTable, string[]>): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map));
  } catch (e) {
    console.warn(`[SyncService] Failed to persist ${storageKey}:`, e);
  }
}

function getKnownSyncedIds(userId: string, table: SyncTable): Set<string> {
  if (!userId) return new Set();
  const map = readPerTableMap(`${SYNCED_IDS_PREFIX}${userId}`);
  return new Set(map[table]);
}

function setKnownSyncedIds(userId: string, table: SyncTable, ids: Set<string>): void {
  if (!userId) return;
  const key = `${SYNCED_IDS_PREFIX}${userId}`;
  const map = readPerTableMap(key);
  map[table] = Array.from(ids);
  writePerTableMap(key, map);
}

function addKnownSyncedIds(userId: string, table: SyncTable, ids: string[]): void {
  if (!userId || ids.length === 0) return;
  const current = getKnownSyncedIds(userId, table);
  ids.forEach((id) => current.add(id));
  setKnownSyncedIds(userId, table, current);
}

function removeKnownSyncedId(userId: string, table: SyncTable, id: string): void {
  if (!userId) return;
  const current = getKnownSyncedIds(userId, table);
  if (current.delete(id)) {
    setKnownSyncedIds(userId, table, current);
  }
}

function getPendingDeletes(userId: string, table: SyncTable): Set<string> {
  if (!userId) return new Set();
  const map = readPerTableMap(`${PENDING_DELETES_PREFIX}${userId}`);
  return new Set(map[table]);
}

function addPendingDelete(userId: string, table: SyncTable, id: string): void {
  if (!userId) return;
  const key = `${PENDING_DELETES_PREFIX}${userId}`;
  const map = readPerTableMap(key);
  const set = new Set(map[table]);
  set.add(id);
  map[table] = Array.from(set);
  writePerTableMap(key, map);
}

function removePendingDeletes(userId: string, table: SyncTable, ids: string[]): void {
  if (!userId || ids.length === 0) return;
  const key = `${PENDING_DELETES_PREFIX}${userId}`;
  const map = readPerTableMap(key);
  const set = new Set(map[table]);
  let changed = false;
  for (const id of ids) {
    if (set.delete(id)) changed = true;
  }
  if (changed) {
    map[table] = Array.from(set);
    writePerTableMap(key, map);
  }
}

/**
 * Mendapatkan daftar ID kategori yang pernah dihapus pengguna pada perangkat ini
 */
export function getDeletedCategoryIds(): Set<string> {
  return readIdSet(DELETED_CATS_KEY);
}

export function markCategoryDeleted(id: string): void {
  const set = getDeletedCategoryIds();
  set.add(id);
  writeIdSet(DELETED_CATS_KEY, set);
}

export function unmarkCategoryDeleted(id: string): void {
  const set = getDeletedCategoryIds();
  if (set.delete(id)) {
    writeIdSet(DELETED_CATS_KEY, set);
  }
}

export function clearDeletedCategories(): void {
  try {
    localStorage.removeItem(DELETED_CATS_KEY);
    localStorage.removeItem(DELETED_TXS_KEY);
  } catch (e) {
    console.warn('[SyncService] Failed to clear deleted IDs:', e);
  }
}

export function getDeletedTransactionIds(): Set<string> {
  return readIdSet(DELETED_TXS_KEY);
}

export function markTransactionDeleted(id: string): void {
  const set = getDeletedTransactionIds();
  set.add(id);
  writeIdSet(DELETED_TXS_KEY, set);
}

/**
 * Mendapatkan daftar kolom yang tidak didukung di skema Supabase sesi ini
 */
export function getUnsupportedColumns(): Set<string> {
  return new Set(sessionUnsupportedColumns);
}

/**
 * Menandai kolom tertentu pada tabel sebagai tidak didukung di sesi ini
 */
export function markColumnUnsupported(table: string, col: string): void {
  sessionUnsupportedColumns.add(`${table}.${col}`);
}

/**
 * Melakukan upsert data ke Supabase secara aman, batching, dan multi-level self-healing
 */
export async function safeUpsert(table: string, payload: any[]) {
  if (!payload || payload.length === 0) return;

  const CHUNK_SIZE = 100;
  for (let i = 0; i < payload.length; i += CHUNK_SIZE) {
    const chunk = payload.slice(i, i + CHUNK_SIZE);
    await upsertChunkWithResilience({
      table,
      rows: chunk,
      unsupportedColumns: sessionUnsupportedColumns,
      executeUpsert: async (targetTable, rows, onConflict) => {
        const { error } = await supabase
          .from(targetTable)
          .upsert(rows, { onConflict });
        return { error };
      },
      onHealForeignKey: async (rows, conflictMode, unsupportedCols) => {
        const sampleUserId = rows[0]?.user_id;
        if (!sampleUserId) return;
        const hasIncomeItems = rows.some((item) => item?.type === 'income');
        const anchors: Record<string, any>[] = [
          {
            id: 'cat-others',
            user_id: sampleUserId,
            name: 'Lain-lain',
            icon: 'CircleEllipsis',
            color: '#64748b',
            type: 'expense',
            budget_limit: 0,
            is_default: true,
            order_index: 7,
            created_at: new Date().toISOString(),
          },
        ];
        if (hasIncomeItems) {
          anchors.push({
            id: 'cat-inc-others',
            user_id: sampleUserId,
            name: 'Pemasukan Lain',
            icon: 'CircleEllipsis',
            color: '#64748b',
            type: 'income',
            budget_limit: 0,
            is_default: true,
            order_index: 4,
            created_at: new Date().toISOString(),
          });
        }
        try {
          const sanitizedAnchors = sanitizeRows('categories', anchors, unsupportedCols);
          await upsertChunkWithResilience({
            table: 'categories',
            rows: sanitizedAnchors,
            unsupportedColumns: unsupportedCols,
            executeUpsert: async (t, r, _conflict) => {
              const { error } = await supabase
                .from(t)
                .upsert(r, { onConflict: conflictMode });
              return { error };
            },
          });
        } catch (anchorErr) {
          console.warn('[SyncService] Failed to auto-seed anchor categories in cloud:', anchorErr);
        }
      },
    });
  }
}

async function flushPendingDeletes(userId: string, table: SyncTable): Promise<void> {
  const pending = Array.from(getPendingDeletes(userId, table));
  if (pending.length === 0) return;

  if (table === 'categories') {
    await supabase.from('budgets').delete().in('category_id', pending).eq('user_id', userId);
  }

  const { error } = await supabase
    .from(table)
    .delete()
    .in('id', pending)
    .eq('user_id', userId);

  if (!error) {
    removePendingDeletes(userId, table, pending);
    pending.forEach((id) => removeKnownSyncedId(userId, table, id));
  } else {
    console.warn(`[SyncService] Failed to flush pending deletes on ${table}:`, error);
  }
}

async function deleteLocalCategorySafely(catId: string, catTypeHint?: 'expense' | 'income'): Promise<void> {
  const cat = await db.categories.get(catId);
  const resolvedType = cat ? getCategoryType(cat) : (catTypeHint || 'expense');
  const fallbackId = resolvedType === 'income' ? 'cat-inc-others' : 'cat-others';

  if (catId !== fallbackId) {
    const relTxs = await db.transactions.where('categoryId').equals(catId).toArray();
    for (const tx of relTxs) {
      await db.transactions.update(tx.id, { categoryId: fallbackId });
    }
    const relRec = await db.recurringExpenses.where('categoryId').equals(catId).toArray();
    for (const r of relRec) {
      await db.recurringExpenses.update(r.id, { categoryId: fallbackId });
    }
    await db.budgets.where('categoryId').equals(catId).delete();
  }

  await db.categories.delete(catId);
}

export const syncService = {
  markCategoryDeleted,
  unmarkCategoryDeleted,
  getDeletedCategoryIds,
  clearDeletedCategories,

  /**
   * Menyelaraskan seluruh data lokal dengan Supabase Cloud secara cepat dan terurut aman.
   */
  async syncAll(userId: string): Promise<{ success: boolean; error?: string }> {
    if (!isSupabaseConfigured || !userId) {
      return { success: true };
    }

    if (ongoingSync) {
      if (ongoingSyncUserId === userId) {
        pendingResyncUserId = userId;
      }
      return ongoingSync;
    }

    ongoingSyncUserId = userId;
    ongoingSync = (async () => {
      try {
        await initializeDefaultData();

        // 1. Sinkronisasi Kategori DAHULU agar relasi kategori valid untuk transaksi & anggaran
        await this.syncCategories(userId);

        // 2. Sinkronisasi Transaksi, Anggaran, dan Pengeluaran Berulang secara konkuren
        await Promise.all([
          this.syncTransactions(userId),
          this.syncBudgets(userId),
          this.syncRecurringExpenses(userId),
        ]);

        return { success: true };
      } catch (err: any) {
        console.error('Data sync failed:', err);
        return { success: false, error: err.message || 'Gagal menyelaraskan data cloud' };
      } finally {
        ongoingSync = null;
        ongoingSyncUserId = null;
        const queuedUser = pendingResyncUserId;
        pendingResyncUserId = null;
        if (queuedUser) {
          void this.syncAll(queuedUser);
        }
      }
    })();

    return ongoingSync;
  },

  /**
   * Sinkronisasi Kategori Dua Arah dengan Rekonsiliasi Duplikasi & Anti-Resurrection
   */
  async syncCategories(userId: string) {
    await flushPendingDeletes(userId, 'categories');

    const { data: cloudCats, error: fetchErr } = await supabase
      .from('categories')
      .select('*')
      .eq('user_id', userId);

    if (fetchErr) {
      console.error('[SyncService] Fetch cloud categories error:', fetchErr);
      throw fetchErr;
    }

    const localCats = await db.categories.toArray();
    const deletedIds = getDeletedCategoryIds();
    const knownSyncedIds = getKnownSyncedIds(userId, 'categories');

    // Pastikan kategori jangkar 'cat-others' & 'cat-inc-others' terdaftar di local database
    const hasOthers = localCats.some((c) => c.id === 'cat-others');
    if (!hasOthers) {
      const defaultOthers: Category = {
        id: 'cat-others',
        name: 'Lain-lain',
        icon: 'CircleEllipsis',
        color: '#64748b',
        type: 'expense',
        isDefault: true,
        order: 999,
        createdAt: new Date().toISOString(),
      };
      await db.categories.put(defaultOthers);
      localCats.push(defaultOthers);
    }
    const hasIncOthers = localCats.some((c) => c.id === 'cat-inc-others');
    if (!hasIncOthers && !deletedIds.has('cat-inc-others')) {
      const defaultIncOthers: Category = {
        id: 'cat-inc-others',
        name: 'Pemasukan Lain',
        icon: 'CircleEllipsis',
        color: '#64748b',
        type: 'income',
        isDefault: true,
        order: 999,
        createdAt: new Date().toISOString(),
      };
      await db.categories.put(defaultIncOthers);
      localCats.push(defaultIncOthers);
    }

    if (cloudCats && cloudCats.length > 0) {
      const cloudIds = new Set(cloudCats.map((c) => c.id));

      // 1. Rekonsiliasi Kategori lokal-only dengan Nama & Tipe Sama di Cloud
      for (const localCat of localCats) {
        if (cloudIds.has(localCat.id)) continue;
        const matchedCloudId = findSameTypeCategoryMatch(localCat, cloudCats);
        if (matchedCloudId && matchedCloudId !== localCat.id) {
          const relTxs = await db.transactions.where('categoryId').equals(localCat.id).toArray();
          for (const tx of relTxs) {
            await db.transactions.update(tx.id, { categoryId: matchedCloudId });
          }
          const relRec = await db.recurringExpenses.where('categoryId').equals(localCat.id).toArray();
          for (const r of relRec) {
            await db.recurringExpenses.update(r.id, { categoryId: matchedCloudId });
          }
          const relBudgets = await db.budgets.where('categoryId').equals(localCat.id).toArray();
          for (const b of relBudgets) {
            await db.budgets.update(b.id, { categoryId: matchedCloudId });
          }
          await db.categories.delete(localCat.id);
          removeKnownSyncedId(userId, 'categories', localCat.id);
        }
      }

      // 2. Refresh local state & kumpulkan referensi kategori lokal yang aktif
      const refreshedLocalCats = await db.categories.toArray();
      const localMap = new Map(refreshedLocalCats.map((l) => [l.id, l]));
      const [localTxs, localBudgets, localRecs] = await Promise.all([
        db.transactions.toArray(),
        db.budgets.toArray(),
        db.recurringExpenses.toArray(),
      ]);
      const referencedCatIds = new Set<string>();
      localTxs.forEach((t) => {
        if (t.categoryId) referencedCatIds.add(t.categoryId);
      });
      localBudgets.forEach((b) => {
        if (b.categoryId) referencedCatIds.add(b.categoryId);
      });
      localRecs.forEach((r) => {
        if (r.categoryId) referencedCatIds.add(r.categoryId);
      });

      // 3. Simpan/perbarui kategori cloud ke Dexie lokal
      const legacyDummyBudgetMap: Record<string, number> = {
        'cat-food': 2500000,
        'cat-transport': 1000000,
        'cat-shopping': 1500000,
        'cat-bills': 1200000,
        'cat-entertainment': 800000,
        'cat-health': 500000,
        'cat-education': 500000,
      };

      const catObjects: Category[] = cloudCats.map((cc) =>
        mapCloudCategoryToLocal(cc, localMap.get(cc.id))
      );
      await db.categories.bulkPut(catObjects);

      // Bersihkan batas anggaran dummy di cloud jika terdeteksi
      const legacyDummyCloudCats = cloudCats.filter((cc) => {
        const rawLimit = cc.budget_limit ? Number(cc.budget_limit) : undefined;
        return rawLimit !== undefined && legacyDummyBudgetMap[cc.id] === rawLimit;
      });
      if (legacyDummyCloudCats.length > 0) {
        const cleanupPayload = legacyDummyCloudCats.map((cc) => ({
          ...mapLocalCategoryToCloudPayload(mapCloudCategoryToLocal(cc, localMap.get(cc.id)), userId),
          budget_limit: 0,
        }));
        await safeUpsert('categories', cleanupPayload);
      }

      // 4. Rencanakan penghapusan lokal (kategori yang dihapus di perangkat lain) vs upload baru
      const syncPlan = planCategorySync({
        localCats: refreshedLocalCats,
        cloudCats,
        deletedIds,
        knownSyncedIds,
        referencedCategoryIds: referencedCatIds,
        stockDefaultIds: STOCK_DEFAULT_CATEGORY_IDS,
      });

      for (const delId of syncPlan.localIdsToDelete) {
        await deleteLocalCategorySafely(delId);
      }

      if (syncPlan.categoriesToUpload.length > 0) {
        const payload = syncPlan.categoriesToUpload.map((cat) =>
          mapLocalCategoryToCloudPayload(cat, userId)
        );
        await safeUpsert('categories', payload);
      }

      const nextSynced = new Set(cloudIds);
      syncPlan.categoriesToUpload.forEach((c) => nextSynced.add(c.id));
      setKnownSyncedIds(userId, 'categories', nextSynced);
    } else if (localCats.length > 0) {
      const validLocalCats = localCats.filter((cat) => !deletedIds.has(cat.id));
      if (validLocalCats.length > 0) {
        const payload = validLocalCats.map((cat) => mapLocalCategoryToCloudPayload(cat, userId));
        await safeUpsert('categories', payload);
        setKnownSyncedIds(userId, 'categories', new Set(validLocalCats.map((c) => c.id)));
      }
    }
  },

  /**
   * Sinkronisasi Transaksi Dua Arah
   */
  async syncTransactions(userId: string) {
    await flushPendingDeletes(userId, 'transactions');

    const { data: cloudTxs, error: fetchErr } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', userId);

    if (fetchErr) {
      console.error('[SyncService] Fetch cloud transactions error:', fetchErr);
      throw fetchErr;
    }

    const localTxs = await db.transactions.toArray();
    const cloudIds = new Set((cloudTxs || []).map((t) => t.id));
    const deletedTxIds = getDeletedTransactionIds();
    const knownSyncedIds = getKnownSyncedIds(userId, 'transactions');

    const availableCats = await db.categories.toArray();
    const validCatIds = new Set(availableCats.map((c) => c.id));
    const catTypeMap = new Map(availableCats.map((c) => [c.id, getCategoryType(c)]));
    const localTxMap = new Map(localTxs.map((l) => [l.id, l]));
    const fallbackExpenseCatId = validCatIds.has('cat-others')
      ? 'cat-others'
      : (availableCats[0]?.id || 'cat-others');
    const fallbackIncomeCatId = validCatIds.has('cat-inc-others')
      ? 'cat-inc-others'
      : fallbackExpenseCatId;

    if (cloudTxs && cloudTxs.length > 0) {
      const txObjects: Transaction[] = cloudTxs.map((ctx) => {
        const localExisting = localTxMap.get(ctx.id);
        const inferredIsIncome =
          ctx.type === 'income' || (ctx.type == null && localExisting?.type === 'income');
        const fallbackForType = inferredIsIncome ? fallbackIncomeCatId : fallbackExpenseCatId;
        const effectiveCatId =
          ctx.category_id && validCatIds.has(ctx.category_id)
            ? ctx.category_id
            : fallbackForType;

        return mapCloudTransactionToLocal(
          ctx,
          effectiveCatId,
          localExisting,
          catTypeMap.get(effectiveCatId)
        );
      });
      await db.transactions.bulkPut(txObjects);

      const txPlan = planEntitySync({
        localItems: localTxs,
        cloudIds,
        deletedIds: deletedTxIds,
        knownSyncedIds,
      });

      if (txPlan.localIdsToDelete.length > 0) {
        await db.transactions.bulkDelete(txPlan.localIdsToDelete);
      }

      if (txPlan.itemsToUpload.length > 0) {
        const payload = txPlan.itemsToUpload.map((tx) => {
          const fallbackForType =
            getTransactionType(tx) === 'income' ? fallbackIncomeCatId : fallbackExpenseCatId;
          const effectiveCatId =
            tx.categoryId && validCatIds.has(tx.categoryId) ? tx.categoryId : fallbackForType;
          return mapLocalTransactionToCloudPayload(tx, userId, effectiveCatId);
        });
        await safeUpsert('transactions', payload);
      }

      const nextSynced = new Set(cloudIds);
      txPlan.itemsToUpload.forEach((tx) => nextSynced.add(tx.id));
      setKnownSyncedIds(userId, 'transactions', nextSynced);
    } else if (localTxs.length > 0) {
      const txPlan = planEntitySync({
        localItems: localTxs,
        cloudIds: new Set<string>(),
        deletedIds: deletedTxIds,
        knownSyncedIds,
      });

      if (txPlan.localIdsToDelete.length > 0) {
        await db.transactions.bulkDelete(txPlan.localIdsToDelete);
      }

      if (txPlan.itemsToUpload.length > 0) {
        const payload = txPlan.itemsToUpload.map((tx) => {
          const fallbackForType =
            getTransactionType(tx) === 'income' ? fallbackIncomeCatId : fallbackExpenseCatId;
          const effectiveCatId =
            tx.categoryId && validCatIds.has(tx.categoryId) ? tx.categoryId : fallbackForType;
          return mapLocalTransactionToCloudPayload(tx, userId, effectiveCatId);
        });
        await safeUpsert('transactions', payload);
        setKnownSyncedIds(userId, 'transactions', new Set(txPlan.itemsToUpload.map((t) => t.id)));
      }
    }
  },

  /**
   * Sinkronisasi Anggaran (Budgets)
   */
  async syncBudgets(userId: string) {
    await flushPendingDeletes(userId, 'budgets');

    const { data: cloudBudgets, error: fetchErr } = await supabase
      .from('budgets')
      .select('*')
      .eq('user_id', userId);

    if (fetchErr) {
      console.error('[SyncService] Fetch cloud budgets error:', fetchErr);
      throw fetchErr;
    }

    const localBudgets = await db.budgets.toArray();
    const availableCats = await db.categories.toArray();
    const validCatIds = new Set(availableCats.map((c) => c.id));
    const knownSyncedIds = getKnownSyncedIds(userId, 'budgets');

    if (cloudBudgets && cloudBudgets.length > 0) {
      const cloudIds = new Set(cloudBudgets.map((b) => b.id));
      const budgetObjects: Budget[] = cloudBudgets.map((cb) => ({
        id: cb.id,
        categoryId: cb.category_id && validCatIds.has(cb.category_id) ? cb.category_id : undefined,
        amount: Number(cb.amount) || 0,
        month: cb.month,
      }));
      await db.budgets.bulkPut(budgetObjects);

      const budgetPlan = planEntitySync({
        localItems: localBudgets,
        cloudIds,
        deletedIds: new Set<string>(),
        knownSyncedIds,
      });

      if (budgetPlan.localIdsToDelete.length > 0) {
        await db.budgets.bulkDelete(budgetPlan.localIdsToDelete);
      }

      if (budgetPlan.itemsToUpload.length > 0) {
        const payload = budgetPlan.itemsToUpload.map((b) => ({
          id: b.id,
          user_id: userId,
          category_id: b.categoryId && validCatIds.has(b.categoryId) ? b.categoryId : null,
          amount: Number(b.amount) || 0,
          month: b.month,
        }));
        await safeUpsert('budgets', payload);
      }

      const nextSynced = new Set(cloudIds);
      budgetPlan.itemsToUpload.forEach((b) => nextSynced.add(b.id));
      setKnownSyncedIds(userId, 'budgets', nextSynced);
    } else if (localBudgets.length > 0) {
      const budgetPlan = planEntitySync({
        localItems: localBudgets,
        cloudIds: new Set<string>(),
        deletedIds: new Set<string>(),
        knownSyncedIds,
      });

      if (budgetPlan.localIdsToDelete.length > 0) {
        await db.budgets.bulkDelete(budgetPlan.localIdsToDelete);
      }

      if (budgetPlan.itemsToUpload.length > 0) {
        const payload = budgetPlan.itemsToUpload.map((b) => ({
          id: b.id,
          user_id: userId,
          category_id: b.categoryId && validCatIds.has(b.categoryId) ? b.categoryId : null,
          amount: Number(b.amount) || 0,
          month: b.month,
        }));
        await safeUpsert('budgets', payload);
        setKnownSyncedIds(userId, 'budgets', new Set(budgetPlan.itemsToUpload.map((b) => b.id)));
      }
    }
  },

  /**
   * Sinkronisasi Pengeluaran Berulang (Recurring Expenses)
   */
  async syncRecurringExpenses(userId: string) {
    await flushPendingDeletes(userId, 'recurring_expenses');

    const { data: cloudRec, error: fetchErr } = await supabase
      .from('recurring_expenses')
      .select('*')
      .eq('user_id', userId);

    if (fetchErr) {
      console.error('[SyncService] Fetch cloud recurring expenses error:', fetchErr);
      throw fetchErr;
    }

    const localRec = await db.recurringExpenses.toArray();
    const availableCats = await db.categories.toArray();
    const validCatIds = new Set(availableCats.map((c) => c.id));
    const fallbackCatId = validCatIds.has('cat-others')
      ? 'cat-others'
      : (availableCats[0]?.id || 'cat-others');
    const knownSyncedIds = getKnownSyncedIds(userId, 'recurring_expenses');

    if (cloudRec && cloudRec.length > 0) {
      const cloudIds = new Set(cloudRec.map((r) => r.id));
      const recObjects: RecurringExpense[] = cloudRec.map((cr) => ({
        id: cr.id,
        title: cr.title || 'Pengeluaran Berulang',
        amount: Number(cr.amount) || 0,
        categoryId:
          cr.category_id && validCatIds.has(cr.category_id) ? cr.category_id : fallbackCatId,
        frequency: cr.frequency as any,
        nextDueDate: cr.next_due_date,
        isActive: Boolean(cr.is_active),
        notes: cr.notes || undefined,
      }));
      await db.recurringExpenses.bulkPut(recObjects);

      const recPlan = planEntitySync({
        localItems: localRec,
        cloudIds,
        deletedIds: new Set<string>(),
        knownSyncedIds,
      });

      if (recPlan.localIdsToDelete.length > 0) {
        await db.recurringExpenses.bulkDelete(recPlan.localIdsToDelete);
      }

      if (recPlan.itemsToUpload.length > 0) {
        const payload = recPlan.itemsToUpload.map((r) => ({
          id: r.id,
          user_id: userId,
          title: r.title || 'Pengeluaran Berulang',
          amount: Number(r.amount) || 0,
          category_id: r.categoryId && validCatIds.has(r.categoryId) ? r.categoryId : fallbackCatId,
          frequency: r.frequency,
          next_due_date: r.nextDueDate,
          is_active: Boolean(r.isActive),
          notes: r.notes || null,
        }));
        await safeUpsert('recurring_expenses', payload);
      }

      const nextSynced = new Set(cloudIds);
      recPlan.itemsToUpload.forEach((r) => nextSynced.add(r.id));
      setKnownSyncedIds(userId, 'recurring_expenses', nextSynced);
    } else if (localRec.length > 0) {
      const recPlan = planEntitySync({
        localItems: localRec,
        cloudIds: new Set<string>(),
        deletedIds: new Set<string>(),
        knownSyncedIds,
      });

      if (recPlan.localIdsToDelete.length > 0) {
        await db.recurringExpenses.bulkDelete(recPlan.localIdsToDelete);
      }

      if (recPlan.itemsToUpload.length > 0) {
        const payload = recPlan.itemsToUpload.map((r) => ({
          id: r.id,
          user_id: userId,
          title: r.title || 'Pengeluaran Berulang',
          amount: Number(r.amount) || 0,
          category_id: r.categoryId && validCatIds.has(r.categoryId) ? r.categoryId : fallbackCatId,
          frequency: r.frequency,
          next_due_date: r.nextDueDate,
          is_active: Boolean(r.isActive),
          notes: r.notes || null,
        }));
        await safeUpsert('recurring_expenses', payload);
        setKnownSyncedIds(
          userId,
          'recurring_expenses',
          new Set(recPlan.itemsToUpload.map((r) => r.id))
        );
      }
    }
  },

  /**
   * Langganan Real-Time WebSocket Supabase
   */
  subscribeToRealtime(userId: string, onDataChanged: () => void) {
    if (!isSupabaseConfigured || !userId) {
      return () => {};
    }

    const channel = supabase
      .channel(`duit-realtime-${userId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'transactions', filter: `user_id=eq.${userId}` },
        () => onDataChanged()
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'categories', filter: `user_id=eq.${userId}` },
        () => onDataChanged()
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'budgets', filter: `user_id=eq.${userId}` },
        () => onDataChanged()
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'recurring_expenses', filter: `user_id=eq.${userId}` },
        () => onDataChanged()
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  },

  /**
   * Upload / Update satu transaksi ke cloud
   */
  async pushTransaction(tx: Transaction, userId: string): Promise<{ success: boolean; error?: string }> {
    return this.pushTransactions([tx], userId);
  },

  /**
   * Upload / Update beberapa transaksi sekaligus ke cloud
   */
  async pushTransactions(txs: Transaction[], userId: string): Promise<{ success: boolean; error?: string }> {
    if (!isSupabaseConfigured || !userId || txs.length === 0) return { success: true };
    try {
      const payload = txs.map((tx) => mapLocalTransactionToCloudPayload(tx, userId, tx.categoryId));
      await safeUpsert('transactions', payload);
      addKnownSyncedIds(
        userId,
        'transactions',
        txs.map((t) => t.id)
      );
      return { success: true };
    } catch (e: any) {
      console.warn('[SyncService] pushTransactions error:', e);
      return { success: false, error: e?.message || 'Gagal menyinkronkan transaksi' };
    }
  },

  /**
   * Hapus satu transaksi dari cloud (queued jika sedang offline)
   */
  async deleteTransaction(id: string, userId: string): Promise<{ success: boolean; error?: string }> {
    markTransactionDeleted(id);
    if (!isSupabaseConfigured || !userId) return { success: true };

    addPendingDelete(userId, 'transactions', id);
    removeKnownSyncedId(userId, 'transactions', id);

    try {
      const { error } = await supabase
        .from('transactions')
        .delete()
        .eq('id', id)
        .eq('user_id', userId);
      if (error) {
        console.warn('[SyncService] deleteTransaction error:', error);
        return { success: false, error: error.message };
      }
      removePendingDeletes(userId, 'transactions', [id]);
      return { success: true };
    } catch (e: any) {
      console.warn('[SyncService] deleteTransaction exception:', e);
      return { success: false, error: e?.message || 'Gagal menghapus transaksi di cloud' };
    }
  },

  /**
   * Upload / Update satu kategori ke cloud
   */
  async pushCategory(cat: Category, userId: string): Promise<{ success: boolean; error?: string }> {
    return this.pushCategories([cat], userId);
  },

  /**
   * Upload / Update beberapa kategori sekaligus ke cloud (misal setelah reorder)
   */
  async pushCategories(cats: Category[], userId: string): Promise<{ success: boolean; error?: string }> {
    if (!isSupabaseConfigured || !userId || cats.length === 0) return { success: true };
    try {
      cats.forEach((c) => unmarkCategoryDeleted(c.id));
      removePendingDeletes(
        userId,
        'categories',
        cats.map((c) => c.id)
      );
      const payload = cats.map((cat) => mapLocalCategoryToCloudPayload(cat, userId));
      await safeUpsert('categories', payload);
      addKnownSyncedIds(
        userId,
        'categories',
        cats.map((c) => c.id)
      );
      return { success: true };
    } catch (e: any) {
      console.warn('[SyncService] pushCategories error:', e);
      return { success: false, error: e?.message || 'Gagal menyinkronkan kategori' };
    }
  },

  /**
   * Hapus kategori dari cloud (queued jika sedang offline)
   */
  async deleteCategory(id: string, userId: string): Promise<{ success: boolean; error?: string }> {
    markCategoryDeleted(id);
    if (!isSupabaseConfigured || !userId) return { success: true };

    addPendingDelete(userId, 'categories', id);
    removeKnownSyncedId(userId, 'categories', id);

    try {
      const { error } = await supabase
        .from('categories')
        .delete()
        .eq('id', id)
        .eq('user_id', userId);
      if (error) {
        console.warn('[SyncService] deleteCategory error:', error);
        return { success: false, error: error.message };
      }
      removePendingDeletes(userId, 'categories', [id]);
      return { success: true };
    } catch (e: any) {
      console.warn('[SyncService] deleteCategory exception:', e);
      return { success: false, error: e?.message || 'Gagal menghapus kategori di cloud' };
    }
  },

  /**
   * Upload / Update satu pengeluaran berulang ke cloud
   */
  async pushRecurringExpense(rec: RecurringExpense, userId: string): Promise<{ success: boolean; error?: string }> {
    if (!isSupabaseConfigured || !userId) return { success: true };
    try {
      const payload = {
        id: rec.id,
        user_id: userId,
        title: rec.title || 'Pengeluaran Berulang',
        amount: Number(rec.amount) || 0,
        category_id: rec.categoryId,
        frequency: rec.frequency,
        next_due_date: rec.nextDueDate,
        is_active: Boolean(rec.isActive),
        notes: rec.notes || null,
      };
      await safeUpsert('recurring_expenses', [payload]);
      addKnownSyncedIds(userId, 'recurring_expenses', [rec.id]);
      return { success: true };
    } catch (e: any) {
      console.warn('[SyncService] pushRecurringExpense error:', e);
      return { success: false, error: e?.message || 'Gagal menyinkronkan pengeluaran berulang' };
    }
  },

  /**
   * Hapus anggaran terkait kategori tertentu dari cloud
   */
  async deleteBudgetByCategory(categoryId: string, userId: string): Promise<{ success: boolean; error?: string }> {
    if (!isSupabaseConfigured || !userId) return { success: true };
    try {
      const { error } = await supabase
        .from('budgets')
        .delete()
        .eq('category_id', categoryId)
        .eq('user_id', userId);
      if (error) {
        console.warn('[SyncService] deleteBudgetByCategory error:', error);
        return { success: false, error: error.message };
      }
      return { success: true };
    } catch (e: any) {
      console.warn('[SyncService] deleteBudgetByCategory exception:', e);
      return { success: false, error: e?.message || 'Gagal menghapus anggaran kategori' };
    }
  },

  /**
   * Reset data lokal ke kondisi awal (dipakai saat logout)
   */
  async resetLocalDataToDefaults(userId?: string) {
    clearDeletedCategories();
    if (userId) {
      try {
        localStorage.removeItem(`${SYNCED_IDS_PREFIX}${userId}`);
        localStorage.removeItem(`${PENDING_DELETES_PREFIX}${userId}`);
      } catch {
        // Ignore storage restrictions
      }
    }
    await db.transaction('rw', db.transactions, db.categories, db.budgets, db.recurringExpenses, async () => {
      await db.transactions.clear();
      await db.budgets.clear();
      await db.recurringExpenses.clear();
      await db.categories.clear();
      await db.categories.bulkPut([...DEFAULT_CATEGORIES, ...DEFAULT_INCOME_CATEGORIES]);
    });
  },
};
