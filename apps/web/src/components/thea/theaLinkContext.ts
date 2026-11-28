import { createContext } from "react";

/**
 * Was beim Folgen eines Verweises von Thea zusaetzlich passiert. Das
 * Seitenpanel schliesst sich auf schmalen Bildschirmen, damit das Ziel
 * sichtbar wird; die Seite /assistent tut nichts.
 */
export interface TheaLinkBehavior {
  onFollowLink?: () => void;
}

export const TheaLinkContext = createContext<TheaLinkBehavior>({});
