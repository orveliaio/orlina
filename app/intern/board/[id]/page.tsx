// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import { ClosedNotice } from "@/components/ui/ClosedNotice";
import { isFiscalYearArchived } from "@/lib/archive-access";
import { bookedCardIds } from "@/lib/card-final-status";
import { activeRows } from "@/lib/trash-visibility";
import { and as trashAnd } from "drizzle-orm";
import { effectiveDoneStatusId } from "@/lib/board-trigger-policy";
import { closedStatusIds } from "@/lib/application-board-roles";
import Link from "next/link";
import { cookies } from "next/headers";
import { Archive, ChartColumn, Settings, Trash2, Columns3 } from "lucide-react";
import { Icon } from "@/components/ui/Icon";
import { PageHeader } from "@/components/ui/PageHeader";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { and, asc, eq, isNull, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { cards, boardCardFields, boardStatuses } from "@/lib/db/schema";
import {
  canConfigureBoardSettings,
  canEditBoard,
  getOfficeMoveRules,
  getBoardMemberUsers,
  requireBoardAccess,
} from "@/lib/authz";
import { canConfigureInventorySettings, getInventoryBoardById } from "@/lib/inventory";
import { getPriorities } from "@/lib/priorities";
import { getAccounts } from "@/lib/accounts";
import { getAssigneesForCards } from "@/lib/assignees";
import { formatCents } from "@/lib/money";
import { KanbanBoard, type KanbanCard } from "@/components/kanban/KanbanBoard";
import { BOARD_VIEW_COOKIE, readBoardView } from "@/components/kanban/board-view-cookie";
import { NewCardButton } from "@/components/kanban/NewCardButton";
import { maskHiddenCardFields } from "@/lib/card-field-projection";
import { budgetDisplayForCards } from "@/lib/card-budget-db";

/** Nicht archivierte Karten des Boards in Spaltenreihenfolge. */
function loadBoardCards(boardId: number) {
  return db
    .select({
      id: cards.id,
      statusId: cards.statusId,
      title: cards.title,
      number: cards.number,
      requestedAmount: cards.requestedAmount,
      decisionRef: cards.decisionRef,
      applicant: cards.applicant,
      submitterEmail: cards.submitterEmail,
      priorityId: cards.priorityId,
      resubmittedAt: cards.resubmittedAt,
      lockedAt: cards.lockedAt,
      withdrawnAt: cards.withdrawnAt,
      withdrawalReason: cards.withdrawalReason,
      amendedAt: cards.amendedAt,
      amendmentSeenAt: cards.amendmentSeenAt,
      eventDate: cards.eventDate,
      deadline: cards.deadline,
      meeting: cards.meeting,
      budgetTitle: cards.budgetTitle,
      notes: cards.notes,
      instructionDate: cards.instructionDate,
      transferDate: cards.transferDate,
      approvedAmount: cards.approvedAmount,
      actualAmount: cards.actualAmount,
      accountId: cards.accountId,
    })
    .from(cards)
    .where(trashAnd(activeRows.cards, and(eq(cards.boardId, boardId), isNull(cards.archivedAt))))
    .orderBy(asc(cards.position), asc(cards.id));
}

export default async function BoardPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const boardId = Number(id);
  const { user, board } = await requireBoardAccess(boardId);
  const loadManage = async () => {
    if (board.inventoryBoardId == null) return canConfigureBoardSettings(user, board);
    const inventory = await getInventoryBoardById(board.inventoryBoardId);
    return !!inventory && canConfigureInventorySettings(user, inventory);
  };
  // Voneinander unabhängige Abfragen gleichzeitig, statt ihre Wartezeiten aufzuaddieren.
  const [canEdit, [archivedCard], manage, statuses, priorities, accounts, cardRows, fieldRows, members, boardArchived] = await Promise.all([
    canEditBoard(user, board),
    effectiveDoneStatusId(board) == null
      ? db.select({ id: cards.id }).from(cards).where(trashAnd(activeRows.cards, and(eq(cards.boardId, boardId), isNotNull(cards.archivedAt)))).limit(1)
      : [],
    loadManage(),
    db
      .select()
      .from(boardStatuses)
      .where(trashAnd(activeRows.boardStatuses, eq(boardStatuses.boardId, boardId)))
      .orderBy(asc(boardStatuses.position)),
    getPriorities(),
    getAccounts(),
    loadBoardCards(boardId),
    db
      .select({ k: boardCardFields.fieldKey })
      .from(boardCardFields)
      .where(
        and(eq(boardCardFields.boardId, boardId), eq(boardCardFields.visible, true)),
      )
      .orderBy(asc(boardCardFields.position)),
    getBoardMemberUsers(board),
    isFiscalYearArchived(board.fiscalYearId),
  ]);
  const showArchive = effectiveDoneStatusId(board) != null || !!archivedCard;
  const priorityLabel = new Map(priorities.map((p) => [p.id, p.label]));
  const accountLabel = new Map(accounts.map((a) => [a.id, a.name]));
  const statusLabel = new Map(statuses.map((s) => [s.id, s.name]));

  // Zugewiesene (mehrere) je Karte in EINER Query nachladen.
  const cardIds = cardRows.map((r) => r.id);
  const [assigneeMap, budgetDisplay, booked, officeMoveRules] = await Promise.all([
    getAssigneesForCards(cardIds),
    budgetDisplayForCards(cardIds),
    board.isApplicationBoard ? bookedCardIds(cardIds) : [],
    canEdit ? null : getOfficeMoveRules(user, board),
  ]);
  const visible = fieldRows.map((r) => r.k);
  const visibleSet = new Set(visible);

  const kanbanCards: KanbanCard[] = cardRows.map((row) => {
    const r = maskHiddenCardFields(row, visibleSet);
    const assignees = (visibleSet.has("assignee") ? assigneeMap.get(r.id) ?? [] : []).map((a) => ({
      id: a.id,
      name: a.name || a.username,
      avatarPath: a.avatarPath,
    }));
    // Search text must obey the same visibility rules as displayed fields.
    const searchText = [
      r.title,
      r.number,
      r.applicant,
      r.submitterEmail,
      visibleSet.has("budget_title") ? budgetDisplay.get(r.id)?.budgetTitle ?? r.budgetTitle : null,
      r.notes,
      r.decisionRef,
      r.deadline,
      r.meeting,
      r.instructionDate,
      r.transferDate,
      assignees.map((a) => a.name).join(" "),
      r.priorityId != null ? priorityLabel.get(r.priorityId) : null,
      visibleSet.has("account") ? budgetDisplay.get(r.id)?.accountName ?? (r.accountId != null ? accountLabel.get(r.accountId) : null) : null,
      statusLabel.get(r.statusId),
      r.requestedAmount != null ? formatCents(r.requestedAmount) : null,
      r.approvedAmount != null ? formatCents(r.approvedAmount) : null,
      r.actualAmount != null ? formatCents(r.actualAmount) : null,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return {
      id: r.id,
      statusId: r.statusId,
      title: r.title,
      number: r.number,
      applicant: r.applicant,
      priorityId: r.priorityId,
      resubmitted: r.resubmittedAt != null,
      // Antragsportal: zurückgezogen (rot, bis die Karte in der Zurückgezogen-Spalte liegt) und neue Fassung.
      withdrawn: r.withdrawnAt != null && r.statusId !== board.withdrawnStatusId ? (r.withdrawalReason || "ohne Begründung") : null,
      amended: r.amendedAt != null && (r.amendmentSeenAt == null || r.amendmentSeenAt < r.amendedAt),
      pendingLock: board.isApplicationBoard && !r.lockedAt && !!statuses.find(s => s.id === r.statusId)?.isLockColumn,
      deadline: r.deadline,
      meeting: r.meeting,
      assignees,
      fields: {
        submitter_email: r.submitterEmail,
        budget_title: visibleSet.has("budget_title") ? budgetDisplay.get(r.id)?.budgetTitle ?? r.budgetTitle : null,
        account: visibleSet.has("account") ? budgetDisplay.get(r.id)?.accountName ?? (r.accountId != null ? accountLabel.get(r.accountId) ?? null : null) : null,
        requested_amount: r.requestedAmount,
        approved_amount: r.approvedAmount,
        actual_amount: r.actualAmount,
        instruction_date: r.instructionDate,
        transfer_date: r.transferDate,
        decision_ref: r.decisionRef,
        event_date: r.eventDate,
      },
      searchText,
    };
  });

  const headerLink = "btn-secondary px-3 lg:px-4";
  return (
    <div>
      {(board.closedAt || boardArchived) && <div className="mb-4"><ClosedNotice closedAt={board.closedAt} archived={boardArchived} what="Dieses Antragsboard" /></div>}
      <PageHeader
        className="mb-5"
        breadcrumbs={[boardArchived ? { label: "Archiv", href: "/archiv" } : { label: "Boards", href: "/intern/boards" }, { label: board.name }]}
        title={board.name}
        badges={<>
          {board.inventoryBoardId != null && <Badge tone="warning">System-Board · Leihvorgänge</Badge>}
          {board.isApplicationBoard && <Badge>Antragsboard</Badge>}
        </>}
        meta={<>
          {board.description && <span className="max-w-prose truncate" title={board.description}>{board.description}</span>}
          <span>{kanbanCards.length} {kanbanCards.length === 1 ? "Karte" : "Karten"}</span>
          <span>{members.length} {members.length === 1 ? "Mitglied" : "Mitglieder"}</span>
        </>}
        actions={<>
          {showArchive && (
            <Link href={`/intern/board/${boardId}/archiv`} className={headerLink} aria-label="Archiv" title="Archiv">
              <Icon icon={Archive} />
              <span className="hidden lg:inline">Archiv</span>
            </Link>
          )}
          <Link href={`/intern/board/${boardId}/statistik`} className={headerLink} aria-label="Statistik" title="Statistik">
            <Icon icon={ChartColumn} />
            <span className="hidden lg:inline">Statistik</span>
          </Link>
          <Link href={`/intern/board/${boardId}/papierkorb`} className={headerLink} aria-label="Papierkorb" title="Papierkorb">
            <Icon icon={Trash2} />
            <span className="hidden lg:inline">Papierkorb</span>
          </Link>
          {manage &&
            (board.inventoryBoardId != null ? (
              <Link href={`/intern/inventar/${board.inventoryBoardId}/einstellungen`} className={headerLink} aria-label="Inventar-Einstellungen" title="Inventar-Einstellungen">
                <Icon icon={Settings} />
                <span className="hidden lg:inline">Inventar-Einstellungen</span>
              </Link>
            ) : (
              <Link href={`/intern/board/${boardId}/einstellungen`} className={headerLink} aria-label="Einstellungen" title="Einstellungen">
                <Icon icon={Settings} />
                <span className="hidden lg:inline">Einstellungen</span>
              </Link>
            ))}
          {canEdit && board.inventoryBoardId == null && <NewCardButton
            boardId={boardId}
            visible={visible}
            priorities={priorities}
            accounts={accounts}
            defaultAccountId={board.defaultAccountId}
            currentUser={{
              id: user.id,
              username: user.username,
              name: user.name,
              avatarPath: user.avatarPath,
            }}
          />}
        </>}
      />

      {statuses.length === 0 ? (
        <div className="card">
          <EmptyState icon={Columns3} title="Noch keine Spalten" description="Dieses Board hat noch keine Spalten. Lege welche in den Einstellungen an." />
        </div>
      ) : (
        <KanbanBoard
          statuses={statuses.map((s) => ({
            id: s.id,
            name: s.name,
            isArchiveTrigger: s.isArchiveTrigger,
            markers: {
              lock: board.isApplicationBoard && s.isLockColumn,
              completed: board.isApplicationBoard && board.completedStatusId === s.id,
              done: effectiveDoneStatusId(board) === s.id,
              receipt: s.isReceiptTrigger,
              receiptTarget: board.receiptToStatusId === s.id,
            },
          }))}
          officeMoveRules={officeMoveRules}
          canEdit={canEdit}
          finalStatusIds={[board.expiredStatusId, board.rejectedStatusId, board.withdrawnStatusId].filter((id): id is number => id != null)}
          closedStatusIds={closedStatusIds(board)}
          bookedCardIds={[...booked]}
          preferenceKey={`orlina:board:${boardId}:user:${user.id}`}
          viewCookie={{ boardId, userId: user.id, initial: readBoardView((await cookies()).get(BOARD_VIEW_COOKIE)?.value, boardId, user.id) }}
          cards={kanbanCards}
          visible={visible}
          priorities={priorities}
          members={members}
        />
      )}
    </div>
  );
}
