// Bereiche der linken Navigation und die festen Einträge am unteren Rand.
export interface NavItem {
  label: string;
  path: string;
  icon?: string;
}

export interface NavGroup {
  /** Stabile ID fuer die aria-labelledby-Verknuepfung zwischen Ueberschrift und Liste. */
  id: string;
  label: string;
  code: string;
  items: NavItem[];
}

export const navGroups: NavGroup[] = [
  {
    id: "ueberblick",
    label: "Überblick",
    code: "01",
    items: [
      { label: "Übersicht", path: "/", icon: "dashboard" },
      { label: "Berichte", path: "/berichte", icon: "reports" },
      { label: "Empfehlungen", path: "/empfehlungen", icon: "sparkles" },
      { label: "Review-Inbox", path: "/review", icon: "inbox" },
      // Kurze Merkzettel ohne Buchung oder Dokument - auch aus Home Assistant
      // (Sprachbefehl, Knopf). Neben der Review-Inbox, weil beide "noch zu
      // erledigen" sammeln.
      { label: "Notizen", path: "/notizen", icon: "sticky-note" },
    ],
  },
  {
    id: "geld",
    label: "Geld",
    code: "02",
    items: [
      { label: "Alle Buchungen", path: "/buchungen", icon: "list" },
      { label: "Explorer", path: "/explorer", icon: "search" },
      { label: "Konten", path: "/konten", icon: "credit-card" },
      { label: "Erstattungen", path: "/erstattungen", icon: "shield" },
      // Rechnungen und Lastschriften, die noch zu bezahlen sind - aus
      // Paperless gelesen oder von Hand erfasst.
      { label: "Offene Zahlungen", path: "/zahlungen", icon: "receipt" },
    ],
  },
  {
    id: "planung",
    label: "Planung",
    code: "03",
    items: [
      { label: "Budget", path: "/budget", icon: "pie-chart" },
      { label: "Verträge", path: "/fixkosten", icon: "file-text" },
      // Fachlich der naechste Nachbar der Vertraege: beide haengen an Fristen
      // und Fixkosten. Nicht in die
      // Gruppe "Geld", weil das Modul kein Geld bewegt.
      { label: "Versicherungen", path: "/versicherungen", icon: "umbrella" },
      // Kein eigener Eintrag "Einnahmen": Einnahmen sind Vertraege mit
      // direction='income' und liegen unter /fixkosten?richtung=einnahmen.
      { label: "Vorschau", path: "/vorschau", icon: "trending-up" },
      { label: "Lebensmittel", path: "/lebensmittel", icon: "shopping-cart" },
    ],
  },
  {
    id: "ablage-import",
    label: "Ablage & Import",
    code: "04",
    items: [
      { label: "Dokumente", path: "/dokumente", icon: "folder" },
      { label: "Importe", path: "/importe", icon: "upload" },
    ],
  },
  {
    id: "vorhaben",
    label: "Vorhaben",
    code: "05",
    items: [
      { label: "Vorhaben", path: "/vorhaben", icon: "home" },
      { label: "Förderungen", path: "/foerderungen", icon: "award" },
    ],
  },
  {
    id: "ziele-vermoegen",
    label: "Ziele & Vermögen",
    code: "06",
    items: [
      { label: "Sparen & Wünsche", path: "/sparen", icon: "target" },
      { label: "Vermögen", path: "/vermoegen", icon: "trending-up" },
      { label: "Schulden", path: "/schulden", icon: "trending-down" },
    ],
  },
  {
    id: "datenverwaltung",
    label: "Datenverwaltung",
    code: "07",
    items: [
      { label: "Regeln", path: "/regeln", icon: "sliders" },
      { label: "Kategorien", path: "/kategorien", icon: "folder" },
      { label: "Datenbank", path: "/datenbank", icon: "database" },
    ],
  },
];

export const footerNavItems: NavItem[] = [
  { label: "Thea", path: "/assistent", icon: "message-circle" },
  { label: "Einstellungen", path: "/einstellungen", icon: "settings" },
];

// Flache Sicht auf dieselben Eintraege: die Routentabelle in App.tsx leitet
// ihre Routen weiterhin hieraus ab, unabhaengig von der Gruppierung.
export const navItems: NavItem[] = [
  ...navGroups.flatMap((group) => group.items),
  ...footerNavItems,
];
