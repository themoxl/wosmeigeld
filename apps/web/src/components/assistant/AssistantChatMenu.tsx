import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { formatChatWhen } from "../../lib/assistantFormat";
import type { ChatListItem } from "../../lib/assistantTypes";

interface AssistantChatMenuProps {
  chats: ChatListItem[];
  loading: boolean;
  error: string | null;
  currentId: string | null;
  /** Ziel fuer "Alle Chats": die Chatseite mit demselben Chat. */
  pageHref: string;
  onSelect: (chatId: string) => void;
  /** Schliesst das Feld; true = Fokus zurueck auf den Verlauf-Knopf. */
  onClose: (focusTrigger: boolean) => void;
}

/**
 * Aufklappfeld "Verlauf" im Kopf des Panels: die eigenen Chats, neueste
 * zuerst, der offene markiert. Ersetzt die fruehere Auswahlliste - neu
 * beginnt man ueber das Plus daneben.
 */
export function AssistantChatMenu({
  chats,
  loading,
  error,
  currentId,
  pageHref,
  onSelect,
  onClose,
}: AssistantChatMenuProps) {
  const listRef = useRef<HTMLUListElement>(null);

  // Beim Oeffnen landet der Fokus auf dem offenen Chat (sonst dem neuesten).
  useEffect(() => {
    const list = listRef.current;
    const target =
      list?.querySelector<HTMLElement>('[aria-current="true"] button') ??
      list?.querySelector<HTMLElement>("button");
    target?.focus({ preventScroll: true });
  }, [chats.length]);

  return (
    <div
      className="thea-popover"
      role="region"
      aria-label="Chats"
      data-testid="assistant-chat-menu"
    >
      <p className="thea-overline">Chats</p>
      {error ? (
        <p className="thea-popover__note thea-popover__note--error" role="alert">
          Chatliste nicht geladen: {error}
        </p>
      ) : loading ? (
        <p className="thea-popover__note" role="status">
          Chats werden geladen …
        </p>
      ) : chats.length === 0 ? (
        <p className="thea-popover__note">
          Noch keine Chats. Ein Chat entsteht mit deiner ersten Frage.
        </p>
      ) : (
        <ul ref={listRef} className="thea-chatmenu">
          {chats.map((chat) => {
            const current = chat.id === currentId;
            const title = chat.title.trim() || "Ohne Titel";
            return (
              <li key={chat.id} aria-current={current ? "true" : undefined}>
                <button
                  type="button"
                  title={title}
                  onClick={() => (current ? onClose(true) : onSelect(chat.id))}
                >
                  <span className="thea-chatmenu__title">{title}</span>
                  <small className="thea-chatmenu__meta">
                    {formatChatWhen(chat.last_message_at ?? chat.updated_at)}
                    {current ? " · offen" : ""}
                  </small>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <Link className="thea-popover__more" to={pageHref} onClick={() => onClose(false)}>
        Alle Chats auf der Chatseite
      </Link>
    </div>
  );
}
