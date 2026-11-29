import { describe, expect, it } from "vitest";
import { formatChatWhen, groupChatsByTime } from "../lib/assistantFormat";
import type { ChatListItem } from "../lib/assistantTypes";

function item(id: string, at: string | null, updated = "2026-01-01T00:00:00Z"): ChatListItem {
  return {
    id,
    title: id,
    created_at: updated,
    updated_at: updated,
    last_message_at: at,
    message_count: 1,
  };
}

// Mittag Ortszeit, damit die Tagesgrenzen in jeder Zeitzone eindeutig sind.
const now = new Date(2026, 10, 29, 12, 0);
const local = (day: number, hour = 9) => new Date(2026, 10, day, hour, 30).toISOString();

describe("Chatliste von Thea", () => {
  it("gruppiert nach Heute, Gestern, 7 und 30 Tagen und Aelter, neueste zuerst", () => {
    const groups = groupChatsByTime(
      [
        item("alt", new Date(2026, 8, 1).toISOString()),
        item("gestern", local(28)),
        item("heute-frueh", local(29, 8)),
        item("woche", local(24)),
        item("heute-spaet", local(29, 11)),
        item("monat", local(5)),
      ],
      now,
    );
    expect(groups.map((group) => [group.label, group.chats.map((chat) => chat.id)])).toEqual([
      ["Heute", ["heute-spaet", "heute-frueh"]],
      ["Gestern", ["gestern"]],
      ["Letzte 7 Tage", ["woche"]],
      ["Letzte 30 Tage", ["monat"]],
      ["Älter", ["alt"]],
    ]);
  });

  it("nimmt ohne Nachricht die Aenderung und sortiert Kaputtes nach unten", () => {
    const groups = groupChatsByTime(
      [
        item("kaputt", "kein Datum"),
        item("ohne-nachricht", null, local(29)),
        item("zukunft", local(30)),
      ],
      now,
    );
    expect(groups.map((group) => [group.key, group.chats.map((chat) => chat.id)])).toEqual([
      ["heute", ["zukunft", "ohne-nachricht"]],
      ["aelter", ["kaputt"]],
    ]);
  });

  it("nennt Heute und Gestern beim Namen, sonst das Datum", () => {
    expect(formatChatWhen(local(29, 16), now)).toMatch(/^Heute, 16:30$/);
    expect(formatChatWhen(local(28, 9), now)).toMatch(/^Gestern, 09:30$/);
    expect(formatChatWhen(local(20, 9), now)).toBe("20.11.2026, 09:30");
    expect(formatChatWhen(null, now)).toBe("–");
  });
});
