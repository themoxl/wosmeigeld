import { useEffect, useState } from "react";
import { Outlet, useLocation, useSearchParams } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider";
import { useHousehold } from "../household/HouseholdProvider";
import { AiActivitySeenContext, useAiActivitySeenState } from "../hooks/useAiActivitySeen";
import { useAiTaskCompletionEffects, useAiTasks } from "../hooks/useAiTaskQueue";
import { useStoredState } from "../hooks/useStoredState";
import { isTheaPage } from "../lib/assistantThea";
import { Sidebar } from "./Sidebar";
import { AiTaskQueueChip } from "./AiTaskQueueChip";
import { AiTaskQueuePanel } from "./AiTaskQueuePanel";
import { AssistantPanel } from "./assistant/AssistantPanel";
import { TheaPill } from "./thea/TheaPill";
import { TheaDraftContext } from "./thea/theaDraftContext";
import { GlobalSearch, GlobalSearchButton } from "./GlobalSearch";
import { PageErrorBoundary } from "./PageErrorBoundary";

/** ?assistent=<chatId> oeffnet Thea (leer = neuer Chat). */
const ASSISTANT_PARAM = "assistent";

interface AssistantState {
  scope: string | null;
  userId: string | undefined;
  mounted: boolean;
  open: boolean;
  chatId: string | null;
  /** Zuletzt gesehener Wert des URL-Parameters */
  seenParam: string | null;
}

export function Layout() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [aiQueueOpen, setAiQueueOpen] = useState(false);
  const [showTheaPill, setShowTheaPill] = useStoredState("assistant.pill.visible", true);
  const aiTasks = useAiTasks();
  useAiTaskCompletionEffects(aiTasks.data);

  const { session } = useAuth();
  const { selectedHouseholdId } = useHousehold();
  const userId = session?.user?.id;
  const seenActivity = useAiActivitySeenState(userId, selectedHouseholdId);
  const canAsk = Boolean(session && selectedHouseholdId);
  const assistantScope = canAsk ? JSON.stringify([userId, selectedHouseholdId]) : null;
  const [searchScope, setSearchScope] = useState<string | null>(null);
  if (searchScope !== null && searchScope !== assistantScope) setSearchScope(null);
  const globalSearchOpen = Boolean(assistantScope && searchScope === assistantScope);
  useEffect(() => {
    if (!assistantScope) return;
    const handleKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchScope(assistantScope);
        setSidebarOpen(false);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [assistantScope]);
  const [draftRequest, setDraftRequest] = useState<{ scope: string; text: string } | null>(null);
  if (draftRequest && draftRequest.scope !== assistantScope) setDraftRequest(null);
  const { pathname } = useLocation();

  // Das KI-Feld lebt hier, ausserhalb von <Outlet>: ein laufender Strom
  // uebersteht so jede Navigation. Der URL-Parameter oeffnet es nur - die
  // Links der Seitenleiste tragen ihn nicht weiter, das Feld soll beim
  // Seitenwechsel aber offen bleiben. Ein neuer Wert wird waehrend des
  // Renderns uebernommen (kein Effekt, der Zustand nachzieht).
  const [searchParams, setSearchParams] = useSearchParams();
  const assistantParam = searchParams.get(ASSISTANT_PARAM);
  const [assistant, setAssistant] = useState<AssistantState>({
    scope: assistantScope,
    userId,
    mounted: assistantParam !== null,
    open: assistantParam !== null,
    chatId: assistantParam || null,
    seenParam: assistantParam,
  });
  if (assistantScope && assistantScope !== assistant.scope) {
    // Ein bestehender Link zum vorigen Haushalt ist kein neuer Öffnungswunsch.
    const requested =
      assistant.scope === null || assistantParam !== assistant.seenParam ? assistantParam : null;
    setAssistant({
      scope: assistantScope,
      userId,
      mounted: requested !== null,
      open: requested !== null,
      chatId: requested || null,
      seenParam: assistantParam,
    });
  } else if (!session && assistant.scope !== null && assistant.mounted) {
    setAssistant({
      ...assistant,
      mounted: false,
      open: false,
      chatId: null,
      seenParam: assistantParam,
    });
  } else if (assistantParam !== assistant.seenParam) {
    setAssistant(
      assistantParam === null
        ? { ...assistant, seenParam: null }
        : {
            ...assistant,
            mounted: true,
            open: true,
            chatId: assistantParam || null,
            seenParam: assistantParam,
          },
    );
  }
  const assistantMounted =
    assistant.mounted &&
    Boolean(session && assistant.scope) &&
    assistant.userId === userId &&
    (assistantScope === null || assistant.scope === assistantScope);
  const assistantVisible = assistantMounted && assistant.open && canAsk && !isTheaPage(pathname);

  const toggleSidebar = () => {
    setSidebarOpen((open) => !open);
  };

  const closeSidebar = () => {
    setSidebarOpen(false);
  };

  const openSearch = () => {
    if (!assistantScope) return;
    setSearchScope(assistantScope);
    closeSidebar();
  };

  const openAssistant = () => {
    setAssistant((current) => ({ ...current, mounted: true, open: true }));
    closeSidebar();
  };

  const openAssistantDraft = (text: string) => {
    if (!assistantScope) return;
    setDraftRequest({ scope: assistantScope, text });
    openAssistant();
  };

  const closeAssistant = () => {
    setAssistant((current) => ({ ...current, open: false }));
    if (assistantParam !== null) {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.delete(ASSISTANT_PARAM);
          return next;
        },
        { replace: true },
      );
    }
  };

  // Pille und Alt+T: ein Einstieg fuer beides (frueher "KI fragen" in
  // Seitenleiste und mobiler Kopfzeile). Schliessen raeumt wie "×" auch den
  // URL-Parameter weg.
  const toggleAssistant = () => {
    if (assistantVisible) closeAssistant();
    else openAssistant();
  };

  const selectAssistantChat = (chatId: string | null) => {
    setAssistant((current) =>
      current.scope === assistantScope && current.mounted ? { ...current, chatId } : current,
    );
  };

  const shellClass = [
    "app-shell",
    sidebarOpen ? "app-shell--sidebar-open" : null,
    assistantVisible ? "app-shell--assistant-open" : null,
    canAsk && showTheaPill ? "app-shell--thea" : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <AiActivitySeenContext.Provider value={seenActivity}>
      <div className={shellClass}>
        <header className="mobile-topbar" data-testid="mobile-topbar">
          <button
            type="button"
            className="mobile-menu-btn"
            aria-label="Navigation öffnen"
            onClick={toggleSidebar}
            data-testid="mobile-menu-toggle"
          >
            Menü
          </button>
          <span className="mobile-topbar-brand">Finanzplaner</span>
          {canAsk && <GlobalSearchButton compact onOpen={openSearch} />}
          <AiTaskQueueChip compact onOpen={() => setAiQueueOpen(true)} />
        </header>
        <Sidebar
          onNavigate={closeSidebar}
          onOpenAiTasks={() => setAiQueueOpen(true)}
          onOpenSearch={canAsk ? openSearch : undefined}
          theaPill={
            canAsk
              ? { visible: showTheaPill, onToggle: () => setShowTheaPill(!showTheaPill) }
              : undefined
          }
        />
        <button
          type="button"
          className="mobile-backdrop"
          aria-label="Navigation schließen"
          onClick={closeSidebar}
        />
        <main className="app-content" data-testid="app-content" onClick={closeSidebar}>
          <TheaDraftContext.Provider value={canAsk ? openAssistantDraft : null}>
            <PageErrorBoundary resetKey={pathname}>
              <Outlet />
            </PageErrorBoundary>
          </TheaDraftContext.Provider>
        </main>
        <div id="workspace-detail-panel" className="app-detail-slot" />
        {assistantMounted && (
          <AssistantPanel
            key={assistant.scope}
            chatId={assistant.chatId}
            visible={assistantVisible}
            onSelectChat={selectAssistantChat}
            onClose={closeAssistant}
            suggestedQuestion={draftRequest?.scope === assistantScope ? draftRequest.text : null}
            onConsumeSuggestion={() => setDraftRequest(null)}
          />
        )}
        {canAsk && (
          <TheaPill
            open={assistantVisible}
            panelMounted={assistantMounted}
            showButton={showTheaPill}
            onToggle={toggleAssistant}
          />
        )}
        <AiTaskQueuePanel open={aiQueueOpen} onClose={() => setAiQueueOpen(false)} />
        {globalSearchOpen && session && selectedHouseholdId && (
          <GlobalSearch
            key={assistantScope}
            token={session.access_token}
            householdId={selectedHouseholdId}
            userId={userId}
            onClose={() => setSearchScope(null)}
          />
        )}
      </div>
    </AiActivitySeenContext.Provider>
  );
}
