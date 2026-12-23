import type { AppDatabase } from '../db/database.js'
import type { SyncedFeishuWorkItem } from './workItemService.js'
import { preferReadableOwner } from './personDisplay.js'

export function upsertFeishuInboxItems(
  db: AppDatabase,
  ownerUserId: string,
  repoId: string,
  items: readonly SyncedFeishuWorkItem[],
): void {
  const previousOwner = db.prepare(
    `SELECT owner FROM feishu_inbox
     WHERE owner_user_id = ? AND external_id = ?`,
  )
  const upsert = db.prepare(
    `INSERT INTO feishu_inbox
      (external_id, owner_user_id, type, title, description, priority, repo_id, owner, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_user_id, external_id) DO UPDATE SET
       type = excluded.type,
       title = excluded.title,
       description = excluded.description,
       priority = excluded.priority,
       repo_id = excluded.repo_id,
       owner = excluded.owner,
       updated_at = excluded.updated_at`,
  )

  for (const item of items) {
    const existing = previousOwner.get(ownerUserId, item.externalId) as
      | { owner: string }
      | undefined
    upsert.run(
      item.externalId,
      ownerUserId,
      item.type,
      item.title,
      item.description,
      item.priority,
      repoId,
      preferReadableOwner(existing?.owner, item.owner),
      item.updatedAt,
    )
  }
}
