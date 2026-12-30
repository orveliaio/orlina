// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

"use client";

import { ActionForm } from "@/components/ActionForm";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { clsx } from "clsx";
import { ChevronsUpDown, LogOut, PanelLeftClose, PanelLeftOpen, Plug, UserRound } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { Icon } from "@/components/ui/Icon";
import { logoutAction } from "@/lib/auth/actions";
import { NavIcon } from "./NavIcon";
import { isNavActive, navGroups, type NavContext } from "./nav-items";
import { SIDEBAR_COOKIE, type SidebarMode } from "./sidebar-mode";

const WIDE = "(min-width: 1280px)";

/**
 * Scrollstand der Navigation; jeder Bereich hat ein eigenes Layout und baut die Leiste neu auf. Vor dem ersten
 * Bereichswechsel gilt der Stand, den der Browser über `scroll-initial-target` selbst gewählt hat.
 */
let navScroll: number | null = null;

type Tip = { text: string; top: number; left: number };

/**
 * Executive-Navy-Seitenleiste (md+): fester dunkler Navigationsanker, der die
 * Papier-Arbeitsfläche rahmt. Eingeklappt schwebt sie als 60 px schmale,
 * abgerundete Icon-Leiste mit Tooltips über der Fläche; die Wahl bleibt im
 * Cookie gespeichert.
 */
export function Sidebar({
  context,
  displayName,
  avatarSrc,
  initialMode,
  search,
}: {
  context: NavContext;
  displayName: string;
  avatarSrc: string | null;
  initialMode: SidebarMode;
  search: ReactNode;
}) {
  const pathname = usePathname() ?? "";
  const [mode, setMode] = useState<SidebarMode>(initialMode);
  const [tip, setTip] = useState<Tip | null>(null);

  const collapsedNow = () => mode === "collapsed" || (mode === "auto" && !window.matchMedia(WIDE).matches);

  useEffect(() => setTip(null), [pathname]);

  // Auf niedrigen Bildschirmen scrollt die Navigation: Stand beibehalten und den
  // offenen Bereich zeigen, statt bei jedem Bereichswechsel nach oben zu springen.
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const list = nav.current;
    if (!list) return;
    if (navScroll != null) list.scrollTop = navScroll;
    const active = list.querySelector<HTMLElement>('[aria-current="page"]')?.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    if (active && active.bottom > box.bottom) list.scrollTop += active.bottom - box.bottom + 16;
    else if (active && active.top < box.top) list.scrollTop -= box.top - active.top + 16;
  }, [pathname]);

  // Direkt nach dem Umschalten liegt der Zeiger noch auf dem Knopf, während die Leiste
  // schrumpft: Der Hinweis erschiene kurz an der falschen Stelle.
  const suppressed = useRef<Element | null>(null);

  function toggle(event: MouseEvent<HTMLButtonElement>) {
    suppressed.current = event.currentTarget;
    const next = collapsedNow() ? "expanded" : "collapsed";
    setMode(next);
    setTip(null);
    document.cookie = `${SIDEBAR_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
  }

  function showTip(target: EventTarget | null, keyboard = false) {
    const element = target instanceof Element ? target.closest<HTMLElement>("[data-sidebar-tip]") : null;
    if (element && element === suppressed.current) return setTip(null);
    suppressed.current = null;
    if (!element || !collapsedNow() || element.getAttribute("aria-expanded") === "true" || (keyboard && !element.matches(":focus-visible"))) return setTip(null);
    const rect = element.getBoundingClientRect();
    const rail = element.closest("aside")?.getBoundingClientRect();
    setTip({ text: element.dataset.sidebarTip ?? "", top: rect.top + rect.height / 2, left: (rail?.right ?? rect.right) + 10 });
  }

  return (
    <aside
      data-sidebar={mode}
      className="app-sidebar bg-executive-navy z-sidebar hidden shrink-0 flex-col overflow-hidden text-chrome-text md:flex"
      onPointerOver={(event) => showTip(event.target)}
      onPointerLeave={() => { suppressed.current = null; setTip(null); }}
      onPointerDown={() => setTip(null)}
      onFocus={(event) => showTip(event.target, true)}
      onBlur={() => setTip(null)}
    >
      <div className="flex h-16 shrink-0 items-center px-2.5">
        <Link
          href="/intern"
          data-sidebar-tip="Orlina"
          className="flex h-10 min-w-0 items-center gap-2 rounded-lg px-1 transition-opacity duration-fast hover:opacity-95 focus-visible:shadow-focus focus-visible:outline-none"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/orlina-mark-dark.svg" alt="" className="h-8 w-8 shrink-0" />
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/orlina-wordmark-dark.svg" alt="Orlina" className="sb-label h-[24px] w-auto" />
        </Link>
      </div>

      <div className="shrink-0 px-2.5 pb-3">{search}</div>

      <nav ref={nav} onScroll={(event) => { navScroll = event.currentTarget.scrollTop; }} aria-label="Hauptnavigation" className="scrollbar-none min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2.5 pb-4">
        {navGroups(context).map((group, index) => (
          <div key={group.label ?? "start"} className={index ? "mt-4" : undefined}>
            {group.label && (
              <>
                <div className="sb-expanded-only truncate px-2.5 pb-1.5 text-2xs font-semibold uppercase tracking-[0.08em] text-[#839AC0]">
                  {group.label}
                </div>
                <div className="sb-collapsed-only mx-2.5 mb-3 h-px bg-white/10" aria-hidden />
              </>
            )}
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const active = isNavActive(item.key, pathname);
                return (
                  <li key={item.key} className={active ? "scroll-my-24 [scroll-initial-target:nearest]" : undefined}>
                    <Link
                      href={item.href}
                      aria-current={active ? "page" : undefined}
                      data-sidebar-tip={item.label}
                      className="group block py-px focus-visible:outline-none"
                    >
                      <span
                        className={clsx(
                          "relative flex h-9 items-center gap-3 whitespace-nowrap rounded-lg px-[11px] text-sm transition-[color,background-color] duration-fast group-focus-visible:shadow-focus",
                          active
                            ? "bg-chrome-active font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                            : "font-medium text-[#CBD6EA] group-hover:bg-chrome-hover group-hover:text-white",
                        )}
                      >
                        {active && (
                          <span
                            className="absolute bottom-1.5 left-0 top-1.5 w-[3px] rounded-r-full bg-[#7DB4FF]"
                            aria-hidden
                          />
                        )}
                        <NavIcon
                          navKey={item.key}
                          size={18}
                          className={clsx(
                            "transition-colors duration-fast",
                            active ? "text-[#7DB4FF]" : "text-[#839AC0] group-hover:text-[#CBD6EA]",
                          )}
                        />
                        <span className="sb-label truncate">{item.label}</span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="sb-footer shrink-0 space-y-1 border-t border-white/10 bg-black/15 p-2.5">
        <button
          type="button"
          onClick={toggle}
          data-sidebar-tip="Seitenleiste ausklappen"
          className="flex h-9 w-full items-center gap-3 whitespace-nowrap rounded-lg px-[11px] text-sm font-medium text-[#9DB0D1] transition-colors duration-fast hover:bg-chrome-hover hover:text-white focus-visible:shadow-focus focus-visible:outline-none"
        >
          <span className="sb-collapsed-only flex items-center">
            <Icon icon={PanelLeftOpen} size={18} className="text-[#839AC0]" />
            <span className="sr-only">Seitenleiste ausklappen</span>
          </span>
          <span className="sb-expanded-only flex min-w-0 items-center gap-3">
            <Icon icon={PanelLeftClose} size={18} className="text-[#839AC0]" />
            <span className="truncate">Einklappen</span>
          </span>
        </button>
        <AccountMenu displayName={displayName} avatarSrc={avatarSrc} collapsedNow={collapsedNow} />
      </div>

      {tip && typeof document !== "undefined" && createPortal(
        <div
          role="tooltip"
          className="pointer-events-none fixed z-popover -translate-y-1/2 whitespace-nowrap rounded-lg border border-white/15 bg-[#091224] px-2.5 py-1.5 text-xs font-medium text-white shadow-lg"
          style={{ top: tip.top, left: tip.left }}
        >
          {tip.text}
        </div>,
        document.body,
      )}
    </aside>
  );
}

function AccountMenu({
  displayName,
  avatarSrc,
  collapsedNow,
}: {
  displayName: string;
  avatarSrc: string | null;
  collapsedNow: () => boolean;
}) {
  const pathname = usePathname();
  const [position, setPosition] = useState<{ left: number; bottom: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const open = position !== null;

  useEffect(() => setPosition(null), [pathname]);

  useEffect(() => {
    if (!open) return;
    const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    items()[0]?.focus({ preventScroll: true });
    const close = () => setPosition(null);
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (target && !menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        buttonRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (!items.length) return;
    const currentIndex = items.findIndex((el) => el === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    } else if (event.key === "Tab") {
      // Portaliertes Menü: Tab schließt und kehrt zum Auslöser zurück, damit der Fokus in der Seitenleiste bleibt.
      event.preventDefault();
      setPosition(null);
      buttonRef.current?.focus({ preventScroll: true });
    }
  }

  function toggle() {
    if (open) return setPosition(null);
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPosition(
      collapsedNow()
        ? { left: rect.right + 10, bottom: window.innerHeight - rect.bottom }
        : { left: rect.left, bottom: window.innerHeight - rect.top + 8 },
    );
  }

  const item = "flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm transition-colors duration-fast focus-visible:bg-neutral-100 focus-visible:outline-none";
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            toggle();
          }
        }}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Konto: ${displayName}`}
        data-sidebar-tip={displayName}
        className="flex h-10 w-full items-center gap-2.5 whitespace-nowrap rounded-lg bg-white/[0.04] px-1.5 text-left text-sm font-medium text-[#E8EFFB] transition-colors duration-fast hover:bg-white/[0.1] hover:text-white focus-visible:shadow-focus focus-visible:outline-none"
      >
        <Avatar username={displayName} src={avatarSrc} size={28} className="ring-1 ring-white/20" />
        <span className="sb-expanded-only min-w-0 flex-1 truncate">{displayName}</span>
        <Icon icon={ChevronsUpDown} size={14} className="sb-expanded-only text-[#839AC0]" />
      </button>
      {position && typeof document !== "undefined" && createPortal(
        <div
          ref={menuRef}
          data-app-popover
          role="menu"
          onKeyDown={onMenuKeyDown}
          // Auch der Link zur gerade offenen Seite schließt das Menü: Der Pfad ändert sich dabei nicht.
          onClick={(event) => { if ((event.target as Element).closest("a")) setPosition(null); }}
          className="fixed z-popover w-56 animate-pop-in rounded-xl border border-subtle bg-surface p-1.5 text-primary shadow-xl"
          style={{ left: position.left, bottom: position.bottom }}
        >
          <div className="truncate px-2.5 pb-1.5 pt-1 text-xs font-medium text-muted">{displayName}</div>
          <Link role="menuitem" href="/intern/konto" className={`${item} text-primary hover:bg-neutral-50`}>
            <Icon icon={UserRound} className="text-muted" />
            Mein Konto
          </Link>
          <Link role="menuitem" href="/intern/konto/verbindungen" className={`${item} text-primary hover:bg-neutral-50`}>
            <Icon icon={Plug} className="text-muted" />
            Verbindungen
          </Link>
          <div className="my-1.5 h-px bg-neutral-150" />
          <ActionForm action={logoutAction}>
            <button role="menuitem" type="submit" className={`${item} w-full text-left text-danger-700 hover:bg-danger-50`}>
              <Icon icon={LogOut} />
              Abmelden
            </button>
          </ActionForm>
        </div>,
        document.body,
      )}
    </>
  );
}
