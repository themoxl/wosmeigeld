import { createContext } from "react";

/** Kontextfragen sind Entwürfe, keine automatisch gesendeten KI-Aufträge. */
export const TheaDraftContext = createContext<((question: string) => void) | null>(null);
