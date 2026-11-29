import type { Category } from '../types';

export interface SyncErrorLike {
  code?: string;
  message?: string;
}

export type ConflictMode = 'id,user_id' | 'id';

export type UpsertExecutor = (
  table: string,
  rows: Record<string, any>[],
  onConflict: ConflictMode
) => Promise<{ error: SyncErrorLike | null }>;

export function extractMissingColumn(err: SyncErrorLike | string | null | undefined): string | null {
  if (!err) return null;
  const msg = typeof err === 'string' ? err : err.message || '';
  const m1 = msg.match(/Could not find the '([^']+)' column/i);
  if (m1) return m1[1];
  const m2 = msg.match(/column "?([^"\s.]+)"? of relation/i);
  if (m2) return m2[1];
  const m3 = msg.match(/column [^.]+\.([^ ]+) does not exist/i);
  if (m3) return m3[1];
  return null;
}

export function isConflictSpecificationError(err: SyncErrorLike | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === '42P10' ||
    err.code === 'PGRST100' ||
    (typeof err.message === 'string' &&
      (err.message.includes('ON CONFLICT specification') ||
        err.message.includes('unique or exclusion constraint') ||
        err.message.includes('on_conflict')))
  );
}

export function isMissingColumnError(err: SyncErrorLike | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === 'PGRST204' ||
    err.code === '42703' ||
    (typeof err.message === 'string' &&
      (err.message.includes('Could not find the') ||
        (err.message.includes('column') && err.message.includes('does not exist'))))
  );
}

export function isForeignKeyViolation(err: SyncErrorLike | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === '23503' ||
    (typeof err.message === 'string' &&
      (err.message.includes('foreign key') ||
        err.message.includes('violates foreign key constraint')))
  );
}

export function isRlsViolation(err: SyncErrorLike | null | undefined): boolean {
  if (!err) return false;
  return (
    err.code === '42501' ||
    (typeof err.message === 'string' &&
      err.message.toLowerCase().includes('row-level security policy'))
  );
}

export function sanitizeRows(
  table: string,
  rows: Record<string, any>[],
  unsupportedColumns: Set<string>
): Record<string, any>[] {
  return rows.map((item) => {
    const clone: Record<string, any> = { ...item };
    for (const key of Object.keys(clone)) {
      if (unsupportedColumns.has(`${table}.${key}`)) {
        delete clone[key];
      }
    }
    return clone;
  });
}

export interface UpsertChunkOptions {
  table: string;
  rows: Record<string, any>[];
  unsupportedColumns: Set<string>;
  executeUpsert: UpsertExecutor;
  onHealForeignKey?: (
    rows: Record<string, any>[],
    conflictMode: ConflictMode,
    unsupportedColumns: Set<string>
  ) => Promise<void>;
}

const FK_TABLES = new Set(['transactions', 'budgets', 'recurring_expenses']);

export async function upsertChunkWithResilience({
  table,
  rows,
  unsupportedColumns,
  executeUpsert,
  onHealForeignKey,
}: UpsertChunkOptions): Promise<void> {
  if (!rows || rows.length === 0) return;

  let workingRows = sanitizeRows(table, rows, unsupportedColumns);
  let conflictMode: ConflictMode = 'id,user_id';
  let fkHealed = false;
  const maxAttempts = 12;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    workingRows = sanitizeRows(table, workingRows, unsupportedColumns);
    const { error } = await executeUpsert(table, workingRows, conflictMode);

    if (!error) {
      return;
    }

    if (isMissingColumnError(error)) {
      const missingCol = extractMissingColumn(error);
      if (missingCol && !unsupportedColumns.has(`${table}.${missingCol}`)) {
        console.warn(`[SyncService] Column '${missingCol}' not found on table '${table}'. Auto-adapting payload...`);
        unsupportedColumns.add(`${table}.${missingCol}`);
        continue;
      }
    }

    if (isConflictSpecificationError(error) && conflictMode === 'id,user_id') {
      console.warn(`[SyncService] Composite conflict unsupported on ${table}. Falling back to onConflict: 'id'...`);
      conflictMode = 'id';
      continue;
    }

    if (isForeignKeyViolation(error) && FK_TABLES.has(table) && !fkHealed) {
      console.warn(`[SyncService] FK constraint error (23503) on ${table}. Self-healing orphaned category IDs...`);
      fkHealed = true;
      if (onHealForeignKey) {
        await onHealForeignKey(workingRows, conflictMode, unsupportedColumns);
      }
      workingRows = workingRows.map((item) => ({
        ...item,
        category_id:
          table === 'budgets' ? null : item?.type === 'income' ? 'cat-inc-others' : 'cat-others',
      }));
      continue;
    }

    if (isRlsViolation(error)) {
      if (workingRows.length > 1) {
        for (const singleRow of workingRows) {
          await upsertChunkWithResilience({
            table,
            rows: [singleRow],
            unsupportedColumns,
            executeUpsert,
            onHealForeignKey,
          });
        }
        return;
      }

      if (workingRows[0]?.is_default) {
        console.warn(`[SyncService] Skipping legacy default row '${workingRows[0]?.id}' due to 42501 RLS conflict.`);
        return;
      }
    }

    console.error(`[SyncService] Upsert error on ${table}:`, error);
    throw new Error(`Gagal menyinkronkan ${table}: ${error.message || 'Unknown error'}`);
  }

  throw new Error(`Gagal menyinkronkan ${table}: terlalu banyak percobaan adaptasi skema.`);
}

export interface PlanCategorySyncInput {
  localCats: Category[];
  cloudCats: Array<{ id: string }>;
  deletedIds: Set<string>;
  knownSyncedIds: Set<string>;
  referencedCategoryIds: Set<string>;
  stockDefaultIds: Set<string>;
}

export interface CategorySyncPlan {
  localIdsToDelete: string[];
  categoriesToUpload: Category[];
}

export function planCategorySync({
  localCats,
  cloudCats,
  deletedIds,
  knownSyncedIds,
  referencedCategoryIds,
  stockDefaultIds,
}: PlanCategorySyncInput): CategorySyncPlan {
  const cloudIds = new Set(cloudCats.map((c) => c.id));
  const localIdsToDelete: string[] = [];
  const categoriesToUpload: Category[] = [];
  const isFreshDeviceWithCloudData = cloudCats.length > 0 && knownSyncedIds.size === 0;

  for (const cat of localCats) {
    if (cloudIds.has(cat.id)) continue;

    if (deletedIds.has(cat.id)) {
      localIdsToDelete.push(cat.id);
      continue;
    }

    const isProtectedAnchor = cat.id === 'cat-others' || cat.id === 'cat-inc-others';

    if (knownSyncedIds.has(cat.id) && !isProtectedAnchor) {
      localIdsToDelete.push(cat.id);
      continue;
    }

    if (
      isFreshDeviceWithCloudData &&
      !isProtectedAnchor &&
      Boolean(cat.isDefault) &&
      stockDefaultIds.has(cat.id) &&
      !referencedCategoryIds.has(cat.id)
    ) {
      localIdsToDelete.push(cat.id);
      continue;
    }

    categoriesToUpload.push(cat);
  }

  return { localIdsToDelete, categoriesToUpload };
}

export interface PlanEntitySyncInput<T extends { id: string }> {
  localItems: T[];
  cloudIds: Set<string>;
  deletedIds: Set<string>;
  knownSyncedIds: Set<string>;
}

export interface EntitySyncPlan<T extends { id: string }> {
  localIdsToDelete: string[];
  itemsToUpload: T[];
}

export function planEntitySync<T extends { id: string }>({
  localItems,
  cloudIds,
  deletedIds,
  knownSyncedIds,
}: PlanEntitySyncInput<T>): EntitySyncPlan<T> {
  const localIdsToDelete: string[] = [];
  const itemsToUpload: T[] = [];

  for (const item of localItems) {
    if (cloudIds.has(item.id)) continue;

    if (deletedIds.has(item.id) || knownSyncedIds.has(item.id)) {
      localIdsToDelete.push(item.id);
      continue;
    }

    itemsToUpload.push(item);
  }

  return { localIdsToDelete, itemsToUpload };
}
