import { useContext, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { safeTheaLinks } from "../../lib/assistantLinks";
import { TheaLinkContext } from "./theaLinkContext";
import "./thea.css";

/** So viele Verweise stehen sofort da; der Rest ist aufklappbar. */
export const VISIBLE_LINKS = 4;

interface TheaLinksProps {
  /** Rohdaten aus ChatMessage.links, tool_result.links oder AssistantProposal.links */
  links: readonly unknown[] | null | undefined;
  label?: string;
}

/**
 * Verweise unter einer Antwort oder Karte als kompakte Chips
 * (docs/THEA.md 4.1/4.2). Nur interne Pfade auf bekannte Routen
 * (lib/assistantLinks.ts) - alles andere wird verworfen, nie gezeigt.
 */
export function TheaLinks({ links, label = "Verweise" }: TheaLinksProps) {
  const safe = useMemo(() => safeTheaLinks(links), [links]);
  const [expanded, setExpanded] = useState(false);
  const { onFollowLink } = useContext(TheaLinkContext);
  if (safe.length === 0) return null;
  const shown = expanded ? safe : safe.slice(0, VISIBLE_LINKS);
  const hiddenCount = safe.length - VISIBLE_LINKS;
  return (
    <ul className="thea-links" aria-label={label} data-testid="thea-links">
      {shown.map((link) => (
        <li key={link.path} className="thea-links__item">
          <Link
            className="thea-link"
            to={link.path}
            onClick={onFollowLink}
            title={link.kind ? `${link.kind}: ${link.label}` : link.label}
          >
            {link.kind && <span className="thea-link__kind">{link.kind}</span>}
            {/* Leerzeichen fuer den zugaenglichen Namen ("Vertrag Streaming");
                im Flex-Container unsichtbar, den Abstand macht gap. */}{" "}
            <span className="thea-link__label">{link.label}</span>
          </Link>
        </li>
      ))}
      {hiddenCount > 0 && (
        <li className="thea-links__item">
          <button
            type="button"
            className="thea-links__more"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? "weniger" : `+${hiddenCount} weitere`}
          </button>
        </li>
      )}
    </ul>
  );
}
