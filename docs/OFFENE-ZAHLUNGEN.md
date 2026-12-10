# Offene Zahlungen und Paperless

Unter **Geld › Offene Zahlungen** steht, was der Haushalt noch bezahlen muss:
Rechnungen, Bescheide mit Nachzahlung, Mahnungen und Beträge, die abgebucht
werden. Die Liste füllt sich auf zwei Wegen:

- **Von Hand:** „+ Zahlung erfassen“, etwa für eine Handwerkerrechnung auf Papier.
- **Aus Paperless-ngx:** Wer seine Post, Mails und Scans in Paperless ablegt,
  verbindet es unter **Einstellungen › Paperless**. wosmeigeld prüft dann jedes
  neue Dokument darauf, ob Geld fällig ist.

## Was mit einem neuen Paperless-Dokument passiert

1. Alle fünf Minuten fragt wosmeigeld Paperless nach Dokumenten, die seit dem
   letzten Mal hinzugekommen sind. Beim ersten Mal sind es die Dokumente ab dem
   eingestellten Starttag (Vorgabe: die letzten 30 Tage). Ältere Dokumente sind
   meist längst bezahlt. „Jetzt abrufen“ holt sofort.
2. Die KI liest den Text, den Paperless erkannt hat, und ordnet das Dokument
   einer dieser Arten zu:

   | Art            | Bedeutung                                                      | Folge                                                |
   | -------------- | -------------------------------------------------------------- | ---------------------------------------------------- |
   | Überweisen     | Rechnung mit Zahlungsaufforderung, Nachzahlung im Bescheid     | offene Zahlung                                       |
   | Wird abgebucht | Lastschrift, Mandatsreferenz, „wird von Ihrem Konto abgebucht“ | offene Zahlung unter „Wird abgebucht“                |
   | Schon bezahlt  | Kassenbon, Quittung, „Betrag dankend erhalten“, Kartenzahlung  | gleich als bezahlt vermerkt                          |
   | Mahnung        | Mahnung, Zahlungserinnerung, Inkasso                           | offene Zahlung, mit der gemahnten Rechnung verknüpft |
   | Keine Zahlung  | Gutschrift, Angebot, Information, Kontoauszug                  | nur in „Geprüfte Dokumente“                          |

3. Dazu liest sie Betrag, Frist, Empfänger, IBAN, Rechnungsnummer und
   Verwendungszweck aus, jeweils mit dem wörtlichen Zitat aus dem Dokument.
   wosmeigeld prüft jede Angabe, bevor sie übernommen wird:
   - Eine IBAN mit falscher Prüfziffer wird nicht übernommen. Die eigene IBAN,
     die bei einer Lastschrift auf der Rechnung steht, auch nicht.
   - Nennt das Dokument nur „zahlbar innerhalb von 14 Tagen“, rechnet
     wosmeigeld das Datum selbst aus und kennzeichnet es.
   - Eine Frist vor dem Rechnungsdatum fällt weg.
   - Dieselbe Rechnungsnummer mit demselben Betrag ein zweites Mal (Mail und
     Scan) wird als „möglicherweise doppelt“ markiert.

Die Zahlung steht sofort in der Liste, auch ungeprüft. Der Haken **geprüft**
ist davon getrennt: Was niemand abhakt, verschwindet nicht. Es gibt keinen
Knopf „alle übernehmen“, jede Zeile wird einzeln geprüft. Ein Dokument, für
das die KI keine Zahlung sah, lässt sich unter „Geprüfte Dokumente“ mit
**Doch bezahlen** in die Liste holen oder **neu prüfen**.

Ist die KI ausgeschaltet oder nicht erreichbar, warten neue Dokumente und die
Seite sagt warum. Der nächste Lauf versucht es wieder.

## Bezahlt erkennen

Nach jedem Import und jedem Bankabruf, der übernommen wurde, sucht wosmeigeld
zu jeder offenen Zahlung eine passende Abbuchung:

- **Pflicht:** Betrag genau gleich, gebucht frühestens fünf Tage vor dem
  Rechnungsdatum. Bei einer Mahnung zählt auch der Betrag ohne Mahngebühr.
- **Pluspunkte:** Rechnungsnummer oder vorgegebener Verwendungszweck in der
  Buchung, Empfänger wiedererkannt, rechtzeitig gebucht.

Daraus wird nur ein **Vorschlag** („Zahlung gefunden …“). Bezahlt ist die
Zahlung erst, wenn jemand **Bestätigen** klickt. Mit **Nicht diese** kommt
dieselbe Buchung für diese Zahlung nie wieder. Passen zwei Buchungen gleich
gut, gibt es keinen Vorschlag. Dann wählt man unter „Als bezahlt markieren“
die richtige Buchung aus. Dort geht auch „bezahlt ohne Buchung“, etwa bar oder
von einem Konto, das wosmeigeld nicht kennt.

Wird eine bestätigte Buchung später entfernt, ist die Zahlung wieder offen.

## Überweisen mit GiroCode

Ist eine Überweisung offen und sind Empfänger, IBAN und Betrag in Euro
bekannt, zeigt die Seitenleiste einen **GiroCode** (EPC-QR-Code). Die
Banking-App liest ihn mit „Foto-Überweisung“ bzw. „QR-Code scannen“ ein und
füllt Empfänger, IBAN, Betrag und Verwendungszweck aus. Freigeben musst du
die Überweisung in der Banking-App selbst – wosmeigeld überweist nie.

## Erinnerungen, Vorschau, Thea und Home Assistant

- **Push aufs Handy:** einmal, wenn eine Überweisung in den nächsten drei
  Tagen fällig wird, und einmal, wenn sie überfällig ist (täglich um 08:15).
  Lastschriften melden sich nicht – da gibt es nichts zu tun. Wie alle
  Mitteilungen ohne Betrag.
- **Liquiditätsvorschau:** Offene Überweisungen stehen dort als „Rechnung: …“
  am Fristtag; überfällige und solche ohne Frist vorsichtig am nächsten Tag.
  Lastschriften fehlen bewusst (sie stecken meist schon als Vertrag in der
  Vorschau), ebenso Rechnungen mit gefundener Abbuchung.
- **Thea** beantwortet „Was muss ich noch zahlen?“ mit derselben Liste und
  verlinkt die einzelnen Zahlungen.
- **Home Assistant** (Bereich Zahlungen): Sensoren „Offene Rechnungen“,
  „Offene Rechnungen Betrag“ und „Überfällige Rechnungen“.

## Zahlstatus in Paperless

Ist **Tags zurückschreiben** eingeschaltet, setzt wosmeigeld an Dokumenten mit
einer Zahlung einen Tag:

- `offen`: offen
- `bezahlt`: bezahlt
- kein Tag: erledigt, muss nicht bezahlt werden

Andere Tags bleiben unberührt. Die beiden Tags legt wosmeigeld bei Bedarf
selbst an, ohne automatische Zuweisung durch Paperless. Ihre Namen lassen sich
in den Einstellungen ändern.

## Paperless verbinden

1. In Paperless einen API-Schlüssel erzeugen: oben rechts **Profil ›
   API-Schlüssel**. Am saubersten ist ein eigener Paperless-Benutzer für
   wosmeigeld. Er braucht diese Rechte:
   - **lesen:** Dokumente, Korrespondenten, Dokumenttypen und Tags
   - **für die Tags:** Dokumente ändern und Tags anlegen

   Außerdem muss er die Dokumente des Haushalts sehen dürfen (Eigentümer- und
   Freigaberechte in Paperless). Ein Schlüssel des eigenen Kontos geht auch.

2. In wosmeigeld unter **Einstellungen › Paperless** die Adresse eintragen,
   unter der der wosmeigeld-Server Paperless erreicht. Das ist die Adresse aus
   Sicht des Servers, nicht unbedingt die aus dem Browser, etwa
   `http://paperless:8000`. Dazu den Schlüssel, dann **Verbindung testen** und
   **Speichern**. Gespeichert wird nur, was Paperless angenommen hat.

Einrichten und ändern darf nur der Owner des Haushalts. Abrufen und Zahlungen
bearbeiten dürfen alle mit Schreibrecht, Betrachter sehen die Liste.

Der Schlüssel liegt nur verschlüsselt in der Datenbank, an diesen Server
gebunden. Er gehört nicht zur Haushaltssicherung. Nach einer Wiederherstellung
wird die Verbindung neu eingerichtet. Geprüfte Dokumente und Zahlungen bleiben
erhalten, auch wenn die Verbindung entfernt wird.

## Was wohin geht

- wosmeigeld kopiert keine Dokumente. Es merkt sich die Paperless-ID, Titel,
  Korrespondent, Dokumenttyp und was die KI gelesen hat. Die Vorschau holt die
  API bei Bedarf aus Paperless und reicht sie nur durch.
- Für die Prüfung geht der von Paperless erkannte Text jedes neuen Dokuments
  an den KI-Anbieter des Haushalts (Einstellungen › KI). Mit einem
  Cloud-Anbieter verlassen diese Texte das Heimnetz, auch Arztrechnungen. Mit
  „Nur Dokumenttypen mit ‚Rechnung‘“ prüft wosmeigeld nur Dokumente dieser
  Typen.
- Offene Zahlungen sehen alle Mitglieder des Haushalts, auch solche aus
  Arztrechnungen.

## Wenn etwas nicht geht

| Anzeige                     | Bedeutung und Abhilfe                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schlüssel abgelehnt         | Paperless nimmt den Schlüssel nicht an oder dem Benutzer fehlen Rechte. Bis ein neuer gespeichert ist, fragt wosmeigeld nicht mehr an.            |
| Nicht erreichbar            | Adresse aus Sicht des Servers prüfen, Paperless läuft? Der nächste Lauf versucht es wieder.                                                       |
| Dokumente warten auf die KI | KI aus oder nicht erreichbar (Einstellungen › KI).                                                                                                |
| Prüfung fehlgeschlagen      | Die KI gab dreimal keine brauchbare Antwort, etwa weil kein Text erkannt wurde. In Paperless ansehen, dann **neu prüfen** oder **doch bezahlen**. |
