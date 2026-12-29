// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

// Folgen des Papierkorbs für Tagesordnungen: weitergegebene TOPs und doppelte Einplanungen.
import type { PoolClient } from "pg";

export type TopicScope = { kind: "topic" | "meeting" | "meeting_area"; id: number };
export const isTopicScope = (kind: string): kind is TopicScope["kind"] => kind === "topic" || kind === "meeting" || kind === "meeting_area";

/** Nicht einzeln gelöschte TOPs, die mit diesem Eintrag verschwinden bzw. zurückkehren. */
const scopeTopics = `select t.id from meeting_topics t left join meetings m on m.id=t.meeting_id where case $1::text
  when 'topic' then t.id=$2 when 'meeting' then t.meeting_id=$2 and t.deleted_at is null else m.area_id=$2 and m.deleted_at is null and t.deleted_at is null end`;
const bumpMeetings = "update meetings set revision=revision+1 where id=any($1) and deleted_at is null";

/**
 * Nach dem Löschen: War ein TOP die weitergegebene Fassung eines anderen, ist dieser wieder maßgeblich.
 * Ohne diesen Schritt wäre das Thema in keiner Sitzung mehr sichtbar und ließe sich nicht erneut weitergeben.
 * Liefert die wieder freigegebenen TOPs für eine spätere Wiederherstellung.
 */
export async function releasePredecessors(client: PoolClient, scope: TopicScope): Promise<number[]> {
  const rows = (await client.query(`with gone as (${scopeTopics})
    select p.id, p.meeting_id from meeting_topics p where p.transferred and p.meeting_id is not null and trash_live_topic(p.id)
      and exists(select 1 from meeting_topics c where c.previous_topic_id=p.id and not c.transferred and c.id in (select id from gone))
      and not exists(select 1 from meeting_topics c where c.previous_topic_id=p.id and c.id not in (select id from gone) and trash_live_topic(c.id))
      and not exists(select 1 from meeting_topics o where o.id<>p.id and o.meeting_id=p.meeting_id and not o.transferred and o.deleted_at is null and (o.finance_card_id=p.finance_card_id or o.is_finance_topic and p.is_finance_topic))
      and not exists(select 1 from meeting_topics o where o.id<>p.id and p.state in ('proposed','scheduled') and not o.transferred and o.state in ('proposed','scheduled') and (o.origin_topic_id=p.origin_topic_id or o.finance_card_id=p.finance_card_id) and trash_live_topic(o.id))
    order by p.id for update of p`, [scope.kind, scope.id])).rows as { id: number; meeting_id: number }[];
  if (!rows.length) return [];
  await client.query("update meeting_topics set transferred=false,hidden_after_transfer=false where id=any($1)", [rows.map((row) => row.id)]);
  await client.query(bumpMeetings, [rows.map((row) => row.meeting_id)]);
  return rows.map((row) => row.id);
}

/** Nach dem Wiederherstellen: holt nach, was während der Zeit im Papierkorb an den eingefrorenen TOPs fehlte. */
export async function reconcileRestoredTopics(client: PoolClient, scope: TopicScope, released: number[]): Promise<void> {
  // Die Kopie ist zurück; ihr Vorgänger gilt wieder als weitergegeben, außer er wurde inzwischen selbst behandelt.
  if (released.length) {
    const reclaimed = (await client.query("update meeting_topics set transferred=true,hidden_after_transfer=(state='scheduled') where id=any($1) and not transferred and state<>'treated' and trash_live_topic(id) returning meeting_id", [released])).rows;
    if (reclaimed.length) await client.query(bumpMeetings, [reclaimed.map((row) => row.meeting_id)]);
  }
  const open = `t.id in (${scopeTopics}) and not t.transferred and t.state in ('proposed','scheduled') and exists(select 1 from meetings m where m.id=t.meeting_id and m.state<>'closed')`;
  // Der Antrag steht inzwischen auf einer anderen Tagesordnung oder wurde dort behandelt: wie beim direkten
  // Wechsel zurückziehen. Eine nur vorgeschlagene Übernahme hat ihre Sitzung noch nicht an der Karte stehen;
  // die abweichende Zuordnung allein besagt deshalb nichts.
  await client.query(`update meeting_topics t set state='withdrawn' where ${open} and exists(select 1 from meeting_topics o where o.finance_card_id=t.finance_card_id and not o.transferred and trash_live_topic(o.id) and o.id not in (${scopeTopics})
    and (o.state in ('proposed','scheduled') or o.state='treated' and exists(select 1 from card_meeting_links l where l.card_id=o.finance_card_id and l.meeting_id=o.meeting_id)))`, [scope.kind, scope.id]);
  // Dasselbe Thema ist inzwischen anderswo aktiv: hier sichtbar als vertagt weiterführen. Ohne persönlichen
  // Ursprung zählt jede Übernahme aus demselben Vorgänger; der Eintrag im Themenspeicher selbst zählt nie.
  await client.query(`update meeting_topics t set state='deferred' where ${open} and exists(select 1 from meeting_topics o where o.meeting_id is not null and not o.transferred and o.state in ('proposed','scheduled') and trash_live_topic(o.id) and o.id not in (${scopeTopics})
    and (o.origin_topic_id=t.origin_topic_id or o.id in (with recursive line(id) as (select t.previous_topic_id union select c.id from meeting_topics c join line on c.previous_topic_id=line.id) select id from line)))`, [scope.kind, scope.id]);
}
