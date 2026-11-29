import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { AssistantChat } from "../components/assistant/AssistantChat";
import { TheaIcon } from "../components/assistant/TheaIcon";
import { TheaGestalt } from "../components/thea/TheaGestalt";
import { useAssistantChats, useDeleteAssistantChat, useTheaStatus } from "../hooks/useAssistant";
import { useStoredState } from "../hooks/useStoredState";
import { chatActivity, formatChatWhen, groupChatsByTime, plural } from "../lib/assistantFormat";
import "../components/assistant/assistant.css";

const NEW_CHAT = "neu";
/** Ab so vielen Chats steht ein Suchfeld ueber der Liste. */
const SEARCH_FROM = 6;

/**
 * Thea in breit: links die eigenen Chats, nach Alter gruppiert (Heute,
 * Gestern, ...), darueber "Neuer Chat" und ab einigen Chats eine Suche;
 * rechts der Chat. `?chat=<id>` waehlt einen Chat, `?chat=neu` beginnt einen
 * neuen; ohne Angabe steht der neueste Chat offen.
 */
export function AssistantPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const chats = useAssistantChats();
  const deleteChat = useDeleteAssistantChat();
  const [showChats, setShowChats] = useStoredState(
    "assistant.page.show-chats",
    window.innerWidth > 820,
  );
  const list = chats.data ?? [];
  const { mood } = useTheaStatus();

  const param = searchParams.get("chat");
  const selectedId =
    param === NEW_CHAT ? null : (param ?? (chats.isSuccess ? (list[0]?.id ?? null) : null));
  const waitingForList = param === null && chats.isPending;

  const select = (chatId: string | null) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("chat", chatId ?? NEW_CHAT);
        return next;
      },
      { replace: true },
    );
  };

  const remove = (chatId: string, title: string) => {
    if (!window.confirm(`Chat „${title || "Ohne Titel"}“ samt Laufprotokollen löschen?`)) return;
    deleteChat.mutate(chatId, {
      onSuccess: () => {
        if (chatId === selectedId) select(null);
      },
    });
  };

  const needle = query.trim().toLocaleLowerCase("de-DE");
  const shown = needle
    ? list.filter((chat) => chat.title.toLocaleLowerCase("de-DE").includes(needle))
    : list;
  const groups = groupChatsByTime(shown);

  return (
    <section className="page assistant-page">
      <div className="page-header">
        <div>
          <h1 className="page-heading assistant-page__heading">
            <TheaGestalt mood={mood} size="head" decorative />
            Thea
          </h1>
        </div>
        <div className="assistant-page__actions">
          {!showChats && (
            <button
              type="button"
              className="thea-icon-btn thea-icon-btn--framed"
              aria-label="Neuer Chat"
              title="Neuer Chat"
              onClick={() => select(null)}
            >
              <TheaIcon name="plus" />
            </button>
          )}
          <button
            type="button"
            className="thea-icon-btn thea-icon-btn--framed"
            aria-expanded={showChats}
            aria-label={showChats ? "Chats ausblenden" : "Chats anzeigen"}
            title={showChats ? "Chats ausblenden" : "Chats anzeigen"}
            onClick={() => setShowChats(!showChats)}
          >
            <TheaIcon name="sidebar" />
          </button>
        </div>
      </div>

      <div className={`assistant-page__layout${showChats ? "" : " assistant-page__layout--focus"}`}>
        {showChats && (
          <nav className="assistant-chatlist" aria-label="Chats">
            <button
              type="button"
              className={`thea-new-chat${
                selectedId === null && !waitingForList ? " thea-new-chat--open" : ""
              }`}
              onClick={() => select(null)}
            >
              <TheaIcon name="plus" />
              <span>Neuer Chat</span>
            </button>
            {list.length > SEARCH_FROM && (
              <div className="thea-chatsearch" role="search">
                <TheaIcon name="search" size={15} />
                <input
                  type="search"
                  aria-label="Chats durchsuchen"
                  placeholder="Suchen"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && query) {
                      event.stopPropagation();
                      setQuery("");
                    }
                  }}
                />
              </div>
            )}
            {chats.isPending && <p className="assistant-chatlist__note">Chats werden geladen …</p>}
            {chats.isError && (
              <p className="assistant-chat__error" role="alert">
                Chatliste nicht geladen: {chats.error.message}
              </p>
            )}
            {chats.isSuccess && list.length === 0 && (
              <p className="assistant-chatlist__note">
                Deine Chats mit Thea erscheinen hier, sobald du etwas fragst.
              </p>
            )}
            {needle && shown.length === 0 && (
              <p className="assistant-chatlist__note" role="status">
                Kein Chat passt zu „{query.trim()}“.
              </p>
            )}
            {groups.map((group) => (
              <section
                key={group.key}
                className="assistant-chatlist__group"
                aria-label={group.label}
              >
                <p className="thea-overline assistant-chatlist__group-title">{group.label}</p>
                <ul>
                  {group.chats.map((chat) => {
                    const title = chat.title.trim() || "Ohne Titel";
                    const active = chat.id === selectedId;
                    return (
                      <li
                        key={chat.id}
                        className={`assistant-chatlist__item${
                          active ? " assistant-chatlist__item--active" : ""
                        }`}
                      >
                        <button
                          type="button"
                          className="assistant-chatlist__open"
                          aria-current={active ? "true" : undefined}
                          title={title}
                          onClick={() => select(chat.id)}
                        >
                          <span className="assistant-chatlist__title">{title}</span>
                          <span className="assistant-chatlist__meta">
                            {formatChatWhen(chatActivity(chat))} ·{" "}
                            {plural(chat.message_count, "Nachricht", "Nachrichten")}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="thea-icon-btn assistant-chatlist__delete"
                          aria-label={`Chat „${title}“ löschen`}
                          title="Chat löschen"
                          disabled={deleteChat.isPending}
                          onClick={() => remove(chat.id, chat.title)}
                        >
                          <TheaIcon name="close" size={14} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
            {deleteChat.isError && (
              <p className="assistant-chat__error" role="alert">
                Nicht gelöscht: {deleteChat.error.message}
              </p>
            )}
          </nav>
        )}
        <div className="assistant-page__chat">
          {waitingForList ? (
            <p className="assistant-empty">Chats werden geladen …</p>
          ) : (
            <AssistantChat chatId={selectedId} onChatCreated={(id) => select(id)} />
          )}
        </div>
      </div>
    </section>
  );
}
