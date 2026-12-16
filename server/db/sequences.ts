/*
 * @Author: Orbit E2E orbit-e2e@example.com
 * @Date: 2026-10-27 19:02:02
 * @LastEditors: Orbit E2E orbit-e2e@example.com
 * @LastEditTime: 2026-12-16 16:59:54
 * @FilePath: /automationPrj/server/db/sequences.ts
 * @Description: 这是默认设置,请设置`customMade`, 打开koroFileHeader查看配置 进行设置: https://github.com/OBKoro1/koro1FileHeader/wiki/%E9%85%8D%E7%BD%AE
 */
import type { AppDatabase } from './database.js';

export function nextSequence(
  db: AppDatabase,
  name: string,
  initial = 1,
): number {
  const current = db
    .prepare('SELECT value FROM sequences WHERE name = ?')
    .get(name) as { value: number } | undefined;
  const next = (current?.value ?? initial - 1) + 1;
  db.prepare(
    `INSERT INTO sequences (name, value) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
  ).run(name, next);
  return next;
}
