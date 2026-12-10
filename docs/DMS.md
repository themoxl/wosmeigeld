# Dokumente, Akten und Haushaltswissen

Wosmeigeld verwendet das Haushalts-DMS als gemeinsame Dokumentenablage. Ein
Original wird hochgeladen und verarbeitet; Akten und Fachbereiche zeigen
Verweise auf dieses Dokument an, keine weiteren Kopien.

## Drei Arten von Akten

- **Fachakte:** Alle mit einem konkreten Objekt verknüpften Dokumente, z. B.
  Vertrag, Buchung, Police, Schaden, Vorhaben, Förderprogrammversion,
  Vermögenswert oder Gericht. Die Akte ist am Objekt verfügbar und ergibt
  sich aus den vorhandenen Dokumentlinks.
- **Eigene Akte:** Eine benannte, manuell zusammengestellte Sammlung von
  Dokumenten, z. B. „Hausbau – Förderwissen“. Ein Dokument kann in beliebig
  vielen Akten liegen. Das Entfernen aus einer Akte löscht kein Original.
  Eigene Akten können Unterakten haben, z. B. „Haus › Strom › Abschläge“.
- **Intelligente Akte:** Eine gespeicherte Suche mit Filtern für Schlagwort,
  Dokumenttyp und/oder Volltext. Aktuelle und neu verarbeitete Treffer tauchen
  automatisch in der Akte auf. Mehrere Filter werden kombiniert. Intelligente
  Akten haben keine Unterakten.

Eine Akte ist kein physischer Speicherordner. Dokumente, Dateiinhalte, OCR und
Versionen bleiben an ihrer bisherigen Stelle. Die Fachverknüpfung bleibt auch
dann gültig, wenn ein Dokument aus einer eigenen Akte entfernt wird.

Die eigenen und intelligenten Akten sind das einzige Ordnersystem. Auch
Erstattungen nutzt sie (siehe „Akten für Erstattungen“); einen zweiten Satz
Ordner gibt es dort nicht mehr.

## Akten-Baum

Der Akten-Baum steht über der Dokumentenliste und lässt sich einklappen. Der
Aktenpfad zeigt, wo man gerade ist; ein Klick auf eine übergeordnete Akte
springt dorthin. Mit „+ Unterakte“ entsteht eine Akte unter der gewählten,
im Bearbeiten-Formular lässt sich die übergeordnete Akte ändern.

- Eine Akte umfasst in der Liste ihre Unterakten. „Unterakten einbeziehen“
  schaltet das für die gewählte Akte ab. Die Wissenssuche in einer Akte und
  Thea beziehen Unterakten ebenfalls ein.
- Ein Baum ist höchstens sechs Ebenen tief. Zyklen lehnt die Datenbank ab,
  auch wenn zwei Personen gleichzeitig verschieben.
- „Akte löschen“ fragt bei Unterakten nach: nur diese Akte (die Unterakten
  rücken eine Ebene nach oben) oder samt Unterakten. Die Dokumente bleiben in
  beiden Fällen erhalten.
- Kennzeichen im Baum: „privat · Person“, „KI“ für eine von der KI angelegte
  Akte und „Erstattungen“ für eine Quellakte.

**Private Akten** gehören zu einer versicherten Person. Sichtbar sind sie nur
für den Owner und Mitglieder mit Gesundheitsfreigabe für diese Person; anlegen
und ändern darf sie, wer die Person verwalten darf. Unterakten einer privaten
Akte sind ebenfalls privat und gehören derselben Person. Eine private Akte
nimmt nur Belege dieser Person auf. Ein allgemeines Dokument in eine private
Akte zu legen heißt, es dieser Person zuzuordnen; die Oberfläche fragt dafür
ausdrücklich nach („Zuordnen und Person übernehmen“). Eine allgemeine Akte
darf Gesundheitsbelege enthalten. Wer keine Freigabe hat, sieht diese
Mitgliedschaften und Zähler nicht.

## Typische Arbeitsweise

1. Ein Dokument entweder im DMS oder direkt am Vertrag, der Buchung usw.
   hinzufügen. Ein bereits vorhandenes Dokument kann erneut verknüpft werden.
2. Im Posteingang die erkannten Metadaten und Tags prüfen. Passende eigene
   Akten werden anhand von Schlagwort, Titel oder Volltext vorgeschlagen.
   Bei Rechnungen und Belegen kann zusätzlich eine passende Buchung zur
   Verknüpfung vorgeschlagen werden. Ausgewählte Vorschläge werden gemeinsam
   mit der Ablage gespeichert. Thea kann das Ablegen eines Dokuments aus dem
   Posteingang als Vorschlagskarte anbieten; die Karte nutzt dieselben
   Vorschläge (Titel und Tags, Verknüpfung und Akten nur auf Wunsch) und legt
   erst nach Bestätigung ab.
3. Akten als eigene Ansicht öffnen. Thea kann mit einer Frage zur ausgewählten
   Akte gestartet werden und die passenden Quellen suchen und lesen, samt
   Unterakten. Sie kann auch vorschlagen, ein oder mehrere Dokumente in eine
   eigene Akte zu legen oder für eine Auswahl die KI-Ablage zu starten; erst
   die bestätigte Vorschlagskarte speichert etwas.

Der Rechnungsabgleich verlangt einen ausdrücklich bezeichneten, eindeutigen
EUR-Endbetrag im gelesenen Dokument, einen erkennbaren Zahlungsempfänger
und genau eine passende gebuchte Ausgabe im Zeitraum zwei Tage vor bis
45 Tage nach dem Dokumentdatum. Widersprüchliche Beträge, mehrere passende
Buchungen und lediglich generische Zahlungsdienstleister liefern keinen
Vorschlag. Eine Rechnung bleibt auch ohne Vorschlag manuell verknüpfbar.

Für Förderwissen können Merkblätter und Richtlinien in einer eigenen Akte
gesammelt werden. Gültigkeits- und Quellenangaben der Dokumente sind zu
beachten; ein gespeichertes Dokument ist keine aktuelle Förderzusage. Die
Berechnungen im Fördercheck bleiben von der Dokumentensuche getrennt.

Im Förderprogramm-Detail öffnet „Wissensakte anlegen“ das DMS mit einem
vorausgefüllten Aktennamen. Diese allgemeine Sammlung entsteht erst nach dem
Speichern. Zusätzlich können Dokumente direkt an eine konkrete gespeicherte
Programmversion gehängt werden. Alte Konditionsstände sind über die
Versionsauswahl zugänglich. Dokumente älterer Versionen werden nicht
stillschweigend als Unterlagen eines neuen Förderstands behandelt.

## Rezepte

Im Bereich Lebensmittel / Gerichte können verarbeitete DMS-Dokumente als
Rezeptquelle ausgewählt werden. Die KI schlägt die im Dokument gefundenen
Gerichtsangaben und Zutaten vor. Der Entwurf wird vor der Übernahme geprüft;
das Original bleibt im DMS. Kosten und Einkaufslisten werden weiterhin aus
den strukturierten Gerichts- und Zutatenangaben im Lebensmittelbereich
ermittelt, nicht vom Modell als Geldbeträge geschätzt.

Der Import liest ein Rezept aus einem begrenzten Ausschnitt eines Dokuments.
Gericht, Zutaten und die Verknüpfung zum Original werden gemeinsam gespeichert.
Im Gericht können weitere Unterlagen angehängt werden; das DMS verweist
zurück auf das Gericht. Die angezeigten Seiten sind die gelesenen Seiten,
kein automatisch verifizierter Beleg für jede einzelne Menge.
Bei früher importierten Rezepten kann der vorhandene Quellenhinweis nach
Bestätigung in eine echte Verknüpfung übernommen werden.

Thea kann den strukturierten Gerichtskatalog und vorhandene Zutaten und
Kostenschätzungen lesen sowie hypothetische Mahlzeitenkombinationen anhand
bekannter Preise ausrechnen. Unbekannte Preise werden nicht als null Euro
behandelt. Ein solcher Vorschlag speichert nicht automatisch einen Wochenplan.

## Gesundheitsbelege

Auch Arztrechnungen, Rezepte, Einreichungen und Leistungsabrechnungen liegen
im DMS, jede Datei genau einmal. Erstattungen führt zu einem solchen Dokument
nur den Gesundheitsteil: Auslese, Vorgang und Bescheid. Ein Beleg kann im DMS
oder unter Erstattungen hochgeladen werden; beide Wege landen in derselben
Ablage.

Nach dem Lesen prüft der Worker jedes neue Dokument. Ein Gesundheitsbeleg
wird einer versicherten Person zugeordnet und in Erstattungen ausgelesen,
wenn alles eindeutig ist:

- Ein sicherer Titel steht im Kopf der ersten Seite (Leistungsabrechnung,
  Einreichung, Nachforderung, Rezept mit Apotheke oder PZN, Arztrechnung mit
  GOÄ/GOZ-Ziffern).
- Die Person ist eindeutig, über Geburtsdatum oder Namen oder weil es nur eine
  aktive Person gibt.
- Wer hochgeladen hat, darf Belege dieser Person verwalten.
- Das Dokument hat höchstens 120 Seiten.

Fehlt etwas davon, erscheint im Posteingang ein Vorschlag
„Möglicher Gesundheitsbeleg“. Er wird erst durch eine ausdrückliche Auswahl
zugeordnet, oder mit „Kein Gesundheitsbeleg“ abgelehnt. Vertragsbriefe der
Versicherung (Beitragsanpassung, Steuer- oder Beitragsbescheinigung,
Versicherungsschein) bleiben allgemeine Dokumente; dort greift der normale
Vorschlag, die Police zu verknüpfen. Dokumente, die vor dieser Erkennung schon
im DMS lagen, prüft ein Hintergrundauftrag alle fünf Minuten nach, aus dem
gespeicherten Seitentext und ohne neue Texterkennung.

Ein Gesundheitsbeleg ist privat. Sehen können ihn nur der Owner und
Mitglieder mit Gesundheitsfreigabe für die Person; ändern nur, wer die
Person verwalten darf. Das gilt für die Datei, Seiten und Seitentext, Felder,
Verknüpfungen, Wiedervorlagen, Verlauf, Akten-Zähler und Sicherung. Ein Mitglied
ohne Freigabe sieht das Dokument gar nicht, auch keinen offenen Vorschlag.

Offene Vorschläge sehen nur der Owner, wer hochgeladen hat, und Mitglieder
mit Freigabe für eine der vorgeschlagenen Personen.

Thea, die Wissenssuche, die KI-Metadaten und die KI-Ablage lesen
Gesundheitsbelege genau so weit, wie die Rechte des Nutzers reichen: wer den
Beleg im DMS sieht, kann ihn auch mit Thea durchsuchen. Rezeptimport,
Vertragsprüfung, Automatik-Regeln, globale Suche, ZIP-Export und Home
Assistant bekommen den Text von Gesundheitsbelegen und offenen Vorschlägen
weiterhin nie. Der Embedding-Index enthält keine Gesundheitsbelege; sie sind
über die Volltextsuche auffindbar. Läuft das Modell bei einem entfernten
Anbieter, gehen für Thea und die KI-Ablage auch Seitentexte von
Gesundheitsbelegen dorthin; die Karte „Mit KI aufräumen“ weist vor dem Start
darauf hin. Der Seitentext bleibt gespeichert, weil Viewer, Suche und erneute
Erkennung ihn brauchen.

Die Auslese in Erstattungen liest auch Blätter mit wenig Schrift, etwa das
Einreichungsblatt einer Versicherungs-App (Einreichungsnummer, Eingangsdatum,
Anzahl Dokumente); es gilt als Einreichung, auch wenn auf den Belegfotos
„Rezept“ steht. Die Fotos danach werden zu Belegen zusammengefasst, denn die
App zählt unter „Dokumente“ Fotos, nicht Belege: Vorder- und Rückseite eines
Rezepts oder Seite 1 und 2 einer Rechnung sind dort zwei Dokumente. Zu einem
Beleg gehören Fotos mit derselben Rechnungsnummer oder demselben Betrag,
Folgeseiten („Seite 2 von 3“), ein Rezept neben seiner Apothekenquittung und
Fotos desselben Ausstellers, deren Beträge dieselbe, verschieden gelesene Zahl
sein können; zwei Nummern oder Monate Abstand trennen. Ein Foto ganz ohne
Betrag gehört zum Foto davor, steht es vorn, zum Foto danach. Als Betrag gilt,
was auf mehreren Fotos steht, sonst der größte (Zwischensummen und Einzelposten
sind kleiner); der Apothekenaufdruck auf dem Rezept tritt hinter die Quittung
zurück. Ist ein bildfähiges Modell eingestellt, sagt es je Foto auch, ob es
ein Rezept oder eine Folgeseite ist. Die Leistungsabrechnung wird Zeile für
Zeile gelesen: Rechnungsbetrag, erstattungsfähig, Erstattung, Selbstbehalt und
„nicht abgerechnete Kosten“ je Beleg-Nr, dazu weitere Tarife desselben Belegs
in Folgezeilen ohne Nr (etwa Zahnbehandlung, Zahnersatz, Prophylaxe); die
Summe der Erstattungen muss den Auszahlungsbetrag ergeben, sonst landet die
Abrechnung in „Bitte prüfen“. Einen Widerspruch zwischen Textregel und KI meldet
sie nur, wo die Regel einen belastbaren Wert hat; die erste Briefkopfzeile als
Anbieter und ein unbekannter Dokumenttyp gehören nicht dazu. „Neu auswerten“
und „Alle neu auswerten“ nehmen keine Bestätigung von Hand zurück: die
bestätigten Werte gelten weiter, die neue Lesung steht zum Vergleich daneben,
und wer sie übernehmen will, bestätigt erneut. Eine automatische Übernahme
weicht der Lesung einer neueren Auslese, solange niemand an den Vorgängen
daraus etwas von Hand getan hat; was die Kette daraus gemacht hat, entsteht
dann neu. Ob ein Beleg ein Duplikat ist, entscheidet
die Lesung, nicht die bestätigten Werte: dieselbe Rechnung, später noch einmal
heruntergeladen, bleibt ein Duplikat, auch wenn am Original von Hand etwas
berichtigt wurde. Ein bestätigter Beleg weicht dabei nur einem älteren, der
selbst bestätigt ist – nie seiner eigenen Kopie.

„Aus Erstattungen entfernen“ nimmt Auslese und Vorgangsbezug weg, das Original
bleibt privat im DMS und wird nicht erneut automatisch übernommen. „Zuordnung
aufheben“ macht es wieder zu einem allgemeinen Dokument; das geht erst, wenn
es nicht mehr in Erstattungen liegt. Wer das Original im DMS löscht, löscht
den Erstattungsbeleg mit.

### Automatische Kette: Einreichung, Abrechnung, Konto

Nach jeder Auslese, nach jedem Bankabruf und nachts gleicht die Kette alles ab,
egal in welcher Reihenfolge die Dokumente kamen:

- Jeder eingereichte Beleg wird ein Vorgang. Ist sein Betrag auf dem Foto
  nicht lesbar, steht „Betrag offen“, nicht 0 €.
- Eine Zeile der Leistungsabrechnung hängt sich an den Beleg mit genau
  demselben Betrag, derselben Person, passender Belegart und Eingang der
  Einreichung bis 45 Tage davor (Einzelrechnungen: 180 Tage ab Rechnungsdatum).
  Mehr steht in der Abrechnung nicht: Rechnungsnummer, Arzt und
  Rechnungsdatum nennt sie je Zeile nicht.
- Automatisch geht das nur, wenn es keine andere Lesart gibt: von beiden Seiten
  eindeutig, oder weil nur so jede Abrechnung ihren Beleg bekommt (zwei
  Monatsrezepte gleichen Betrags, je eine Abrechnung kurz danach). Ist nur
  egal, welcher von gleichwertigen Belegen es ist – derselbe Beleg ein zweites
  Mal eingereicht, zwei gleiche Behandlungen –, bekommt die frühere Abrechnung
  den früheren Beleg; ein übrig bleibender gleicher Beleg steht als „doppelt
  eingereicht“.
- Sonst wird die Zeile ein Vorschlag „Passt das zusammen?“, beim Lesen
  berechnet. Gefragt wird bei gleichem oder ungelesenem Betrag und bei bis zu
  10 € Abweichung (etwa eine Mahnung mit Gebühren eingereicht), nie
  automatisch. Nimmt man ihn an, gilt der Betrag der Abrechnung; der alte
  bleibt an der Verknüpfung stehen.
- Eine Zeile, zu der dem Betrag nach kein Beleg passt (per Post, früher
  eingereicht), bekommt einen eigenen Vorgang. Kommt die Einreichung später,
  hängt sich ihr Beleg daran, statt einen zweiten anzulegen. Dieselbe
  Abrechnung zweimal hochgeladen zählt einmal.
- Eine Gutschrift mit genau dem Auszahlungsbetrag bis zehn Tage nach der
  Abrechnung wird zugeordnet; deckt sie mehrere Vorgänge, nach den bewilligten
  Beträgen aufgeteilt.
- Jeder automatische Schritt ist gekennzeichnet und lässt sich zurücknehmen;
  Zurückgenommenes und „Passt nicht“ kommen beim nächsten Lauf nicht wieder.
  Von Hand geänderte oder abgehakte Vorgänge fasst die Kette nicht mehr an.
- Nennen Abrechnungen weitere Patienten (Kinder beim Träger), fragt eine Karte
  einmal: alles bei dieser Person lassen oder je Patient eine Person. Der
  Patient steht in jedem Fall am Vorgang, sobald nicht sicher ist, dass die
  Abrechnung die Person selbst meint. Ist der Name der Person in der App zu
  kurz für diese Aussage (ein Wort, ein Kurzname), steht deshalb an jedem
  Vorgang der Name aus der Abrechnung, und eigene Personen legt „Je Patient
  eine Person“ nur für Namen an, die sicher jemand anderes sind. Mit dem
  vollen Namen der Person erkennt die App sie in den Abrechnungen wieder.

### Prüfmatrix

Das erste Register in Erstattungen ist eine Prüfmatrix: eine Zeile je Fall
(eingereichter Beleg) des gewählten Jahres, gruppiert nach Einreichung;
Vorgänge aus Abrechnungen ohne Einreichung stehen am Ende. Ein Beleg aus
mehreren Fotos ist eine Zeile. Die Spalten stehen in drei Gruppen, die sich
einzeln ein- und ausblenden lassen:

- **Nachweise** – je Dokument-Rolle, welches Dokument zum Fall gehört: Beleg
  (die Fotos der Einreichung, „S. 2–6“), Abrechnung (Nummer der
  Leistungsabrechnung) und Konto (Datum des Eingangs). Fehlt ein Nachweis, der
  da sein müsste, steht „fehlt“, nie 0; trifft er nicht zu, „–“.
- **Werte** – angefragt, übernommen (erstattungsfähig), Selbstbehalt,
  erstattet, Quote, Abzug und auf dem Konto. Ein Klick auf einen Wert zeigt
  seine Fundstelle: das Dokument, die Seite, die gelesene Stelle markiert. Der
  Abzug ist lila, wenn ihn der Selbstbehalt ganz erklärt (laut Tarif, kein
  Kürzungsgrund), rot, wenn die Kasse gekürzt hat, grau bei doppelt
  Eingereichtem.
- **Prüfungen** – drei Prüfpunkte je Fall, nach festen Regeln: „Beleg =
  Abrechnung“ (Betrag laut Belegfotos gleich Rechnungsbetrag laut Abrechnung),
  „Voll übernommen“ (übernommen gleich angefragt, ein Abzug also nur durch den
  Selbstbehalt; sonst „gekürzt um …“) und „Konto = Erstattung“ (der Eingang
  gleich der Erstattung). Ergebnis: passt, Abweichung, offen (noch nichts zu
  prüfen), fehlt, nicht lesbar oder trifft nicht zu.

Das Ergebnis der Regel und dein Urteil sind getrennt. Je Prüfpunkt urteilst
du „Passt“ oder „Feststellung“ (mit Prüfvermerk, etwa „Kürzung nachfragen“);
das Urteil bezieht sich auf die Werte, die du gesehen hast. Ändern sie sich
später – eine neue Abrechnung, ein anderer Betrag –, steht das Urteil als
„Urteil entfällt“ da und der Prüfpunkt ist wieder offen. Oben zählt der
Fortschritt die beurteilten Prüfpunkte. Ein Klick auf einen Prüfpunkt öffnet
daneben die Ansicht „Prüfpunkte im Fall“: die Quellen (Beleg, Abrechnung,
Konto), die beiden verglichenen Fundstellen als Ausschnitt nebeneinander,
darunter die ganze Seite. „Fall ✓“ setzt alle offenen Prüfpunkte eines Falls
auf „Passt“ und hakt den Fall ab; eine Feststellung überschreibt es nie. Ein
„Alles übernehmen“ über alle Fälle gibt es bewusst nicht. Tastatur: J =
Passt, N = Feststellung, Pfeil links/rechts = vorheriger/nächster offener
Prüfpunkt, Pfeil hoch/runter = Zeile, Escape schließt die Ansicht. Filter:
Alle, Zu prüfen, Abweichungen, Feststellungen, Ohne Abrechnung.

Die Summen oben gehen auf: Angefragt = Erstattet + Eigenanteil + noch ohne
Abrechnung, als Satz darunter nachzurechnen. Der Eigenanteil ist bei
abgerechneten Belegen alles, was nicht erstattet wurde (Selbstbehalt, nicht
Erstattungsfähiges, Kürzung nach Tarif); der Selbstbehalt steht als „davon“
dabei, Erstattetes, das noch nicht auf dem Konto ist, als „unterwegs“. Doppelt
Eingereichtes und Belege mit unbekanntem Betrag zählen in keiner Summe und
werden darunter genannt; die Fußzeile summiert die sichtbaren Zeilen genauso.

„Doppelt eingereicht“ heißt: die Kasse hat den Beleg nicht abgerechnet, und
derselben Person ist derselbe Betrag bei einem anderen Beleg schon abgerechnet
(erstattet oder als Selbstbehalt angenommen) – oder derselbe Beleg (gleiches
Rechnungsdatum, gleicher Betrag) ist schon abgerechnet. Er zählt nicht als
offenes Geld.

Hat die Auslese die Fotos einer Einreichung falsch zusammengefasst, ordnet
„Fotos neu zuordnen“ beim Beleg-Nachweis sie von Hand: je Seite, zu welchem
Beleg sie gehört. Die Werte kommen aus der gespeicherten Lesung je Foto, es
wird nichts neu gelesen; die Zuordnung gilt wie eine Handbestätigung, keine
spätere Lesung überschreibt sie. Die Vorgänge der geänderten Belege entstehen
neu, ihre Prüfurteile verfallen. Bei Einreichungen, die vor dieser Funktion
gelesen wurden, fehlt die Lesung je Foto; dann einmal „Neu auswerten“.

Bei offener Zuordnung stehen „Passt“ und „Passt nicht“ in der Ansicht. Hängt
eine Abrechnung falsch an einem Beleg (auch eine selbst mit „Passt“
bestätigte), löst „Zuordnung lösen“ sie nach einer Rückfrage; die Abrechnung
sucht sich dann einen anderen Beleg oder wird ein eigener Vorgang. Ein
Vermerk zum Fall bleibt daneben möglich.

## Akten für Erstattungen

In Erstattungen wählt man unter „Akten für Erstattungen“ eine oder mehrere
eigene Akten als Quelle. Das dürfen der Owner und Mitglieder, die alle
aktiven Personen verwalten dürfen.

- Was in einer Quellakte oder ihren Unterakten liegt, ist Erstattungsmaterial.
  Der Worker prüft solche Dokumente einmal nach. Belege mit eindeutiger Person
  werden übernommen, sonst erscheint ein Vorschlag mit den möglichen Personen.
  Vertragsbriefe der Versicherung bleiben allgemeine Dokumente.
- Das gilt nur für Dokumente, die ein Mensch in die Akte gelegt hat (auch per
  Upload in die Akte). Was die KI-Ablage dort einsortiert, bleibt, wie es ist:
  Die KI macht kein Dokument zum Gesundheitsbeleg und blendet so nichts vor
  anderen Mitgliedern aus.
- Erstattungen zeigt links den Baum der Quellakten und der Akten, in denen
  seine Belege liegen, dazu „Alle Belege“ und „Ohne Akte“. Ein Upload in
  Erstattungen kann direkt in eine Akte gehen.
- „Aus Erstattungen entfernen“ nimmt einen Beleg auch aus den Quellakten,
  damit er nicht wieder übernommen wird. Die Bestätigung sagt das.
- Eine private intelligente Akte kann zusätzlich nach Kostenträger filtern.
  Sie zeigt nur verlässlich zugeordnete Belege der Person, etwa bestätigte
  oder eindeutig belegte Versichererangaben.

Frühere Installationen hatten eigene Erstattungsordner. Ein Hintergrundauftrag
zieht sie einmalig in Akten um: eine allgemeine Akte „Erstattungen“ als
Quelle, darunter eine private Akte pro Person. Manuelle Ordner werden private
Unterakten mit derselben ID, sodass alte Links weiter funktionieren;
Kostenträgerordner werden private intelligente Akten. Belege mit eigener Datei
kommen dabei ins DMS, die Altdatei bleibt liegen. Danach lehnen die alten
Ordner-Routen Änderungen ab.

## KI-Ablage

Die KI-Ablage räumt Dokumente im Hintergrund auf. Sie ist ausgeschaltet, bis
der Owner sie einschaltet: über die Karte „Mit KI aufräumen“ über der Liste,
die auch den Bestand abarbeitet, oder mit dem Schalter unter „KI-Ablage“ in
der Werkzeugleiste. Danach nimmt sie sich neu hochgeladene Dokumente vor,
sobald sie gelesen sind. Über eine Vorschlagskarte von Thea lässt sie sich
auch gezielt für eine Akte samt Unterakten, den Posteingang oder eine Auswahl
starten (höchstens 500 Dokumente pro Anfrage). „KI-Ablage › Posteingang jetzt
ablegen“ gibt alle Dokumente im Posteingang sofort an die KI, auch wenn der
Schalter aus ist.

Pro Dokument kann sie:

- einen Titel nach dem Muster „Absender – Gegenstand (Monat Jahr)“ setzen,
- Dokumenttyp und Dokumentdatum setzen (das Datum nur, wenn es im Text steht),
- Tags aus dem vorhandenen Vokabular ergänzen,
- das Dokument in eine passende eigene Akte legen oder dafür einen neuen
  Pfad anlegen und es damit aus dem Posteingang nehmen,
- Duplikate ausblenden (siehe unten).

Grenzen, an die sie sich hält:

- Von Hand gesetzte Titel, Typen und Daten fasst sie nicht an. Tags ergänzt
  sie nur, sie entfernt keine.
- Ein Dokument, das schon von Hand in einer Akte liegt, sortiert sie nicht um.
- Sie legt nur eigene Akten an, keine intelligenten. Neue Akten entstehen nur
  bei hoher Sicherheit, und nur so viele, wie im Verhältnis zur Zahl der
  Dokumente vertretbar ist.
- Für einen Gesundheitsbeleg sieht sie nur allgemeine Akten und die privaten
  Akten seiner Person. Neue Akten für Gesundheitsbelege sind immer privat,
  damit kein Aktenname etwas an andere Mitglieder verrät. Personen ordnet sie
  nicht zu; das bleibt bei der Gesundheitserkennung.
- Offene Gesundheitsvorschläge und Dokumente in laufender Auslese wartet sie
  ab.

Jede Änderung steht in einem Journal. Im Dokument zeigt der Abschnitt zur
KI-Ablage, was sie geändert hat, mit „Rückgängig“; unter „KI-Ablage › Letzte
KI-Änderungen“ nimmt „Lauf zurücknehmen“ einen ganzen Lauf zurück.
Rückgängig nimmt nur Werte zurück, die seitdem niemand geändert hat, und sagt
sonst, was bleibt. Von der KI angelegte
Akten verschwinden dabei nur, wenn sie leer und unverändert sind. Ein
zurückgenommenes Dokument legt die KI nicht von selbst erneut ab, sondern nur
auf Anfrage: „Erneut ablegen lassen“ im Dokument oder „Posteingang jetzt
ablegen“.

Die KI-Ablage nutzt das im Haushalt eingestellte Modell; ohne Modell oder
ohne Bestätigung eines entfernten Anbieters startet sie nicht. Fortschritt
und Abbrechen laufen über die KI-Warteschlange.

## Duplikate

Duplikate erkennt die App ohne KI, immer innerhalb desselben Bereichs
(allgemein oder dieselbe Person): gleiche Datei, gleicher Seitentext oder ein
Duplikat-Urteil aus Erstattungen. Es bleibt das Dokument, in das schon Arbeit
geflossen ist (Verknüpfungen, Wiedervorlagen, eigene Akten, eigener Titel),
sonst das mit mehr Text, sonst das ältere.

Ein Duplikat ohne eigene Arbeit wird ausgeblendet und erscheint unter
„Duplikate“. Das Dokument zeigt einen Hinweis mit „Original öffnen“ und
„Kein Duplikat“; danach markiert die App dieses Paar nie wieder. Ein
schlichtes „Rückgängig“ ist kein solches Urteil: Legt die KI das Dokument
später erneut ab, blendet sie das Duplikat wieder aus. Steckt in
beiden Dokumenten Arbeit, gibt es nur einen Hinweis und nichts wird
ausgeblendet. Gelöscht wird nichts.

## Berechtigungen

Das allgemeine DMS bleibt haushaltsgebunden. Gesundheitsbelege, private Akten,
Zähler und Dokumentzuordnungen folgen denselben Personenrechten: wer keine
Freigabe für eine Person hat, sieht weder ihre Belege noch ihre privaten
Akten, und auch keine Hinweise darauf in allgemeinen Akten, Zählern, Pfaden
oder Duplikat-Hinweisen. Die Datenbank erzwingt das, nicht nur die
Oberfläche. Die KI-Ablage einschalten darf nur der Owner.

Thea recherchiert lesend unter den vorhandenen Rechten. Vorschläge zur
Zuordnung oder zur Übernahme ausgelesener Informationen werden erst nach einer
ausdrücklichen Bestätigung über die fachliche API gespeichert. Nicht jeder
erkannte Wert ist automatisch eine bestätigte fachliche Angabe.

## Erfassung und lernende Ablage

Im DMS befindet sich der kompakte Bereich **Wissen & Werkzeuge**. Er wird
erst beim Öffnen geladen, damit die normale Dokumentenliste übersichtlich
und schnell bleibt.

- Gespeicherte **EML-Dateien** können vor dem Import geprüft werden. Der
  Import verarbeitet nur ausdrücklich ausgewählte PDF-, JPEG- und PNG-Anhänge
  (maximal 20 Anhänge, 45 MiB E-Mail). Identische bestehende Dateien werden
  wiederverwendet, auf Wunsch in der gewählten manuellen Akte. Kein Zugriff
  auf ein Mailkonto, kein Laden von HTML oder externen Mailinhalten.
- **Ablageregeln** können aus einem vorhandenen Dokument gemerkt oder manuell
  angelegt werden. Dokumenttyp, Tag und Textphrase werden kombiniert; die
  Regel schlägt zusätzliche Tags und/oder eine manuelle Akte vor. Sie lässt
  sich deaktivieren oder bearbeiten. Die Stapelvorschau umfasst höchstens
  50 passende Dokumente. Nur bestätigte, unveränderte Vorschläge werden
  gemeinsam gespeichert, mit Prüfung gegen zwischenzeitliche Änderungen.
- Die Browser-Uploadoption „Foto aufnehmen / wählen“ nutzt die Kameraauswahl
  unterstützender Mobilbrowser. Die native App nutzt den System-Dateiwähler
  für vorhandene PDF- und Bilddateien; ein eigener Scanner ist nicht Bestandteil
  dieser Erfassung.

## Wissensquellen und Suche

Textnotizen und eingefügte Webseiteninhalte können mit Titel, Quell-URL und
Datum als durchsuchbares Dokument gespeichert werden. Die URL ist eine
Quellenangabe, keine automatische Webanfrage. Erfasst wird der eingefügte
Text, nicht eine live aktualisierte Webseite. Das PDF bleibt im normalen
DMS und kann wie jedes andere Dokument verknüpft werden.

Die Wissenssuche findet Textpassagen auf den bereits ausgelesenen Seiten,
auf Wunsch innerhalb einer Akte. Ein Treffer führt direkt zum Dokument und
zur Fundstellenseite. Thea kann dieselbe Passage-Suche nutzen.

Die globale Suche im Web durchsucht außerdem die wesentlichen Fachbereiche
des aktuellen Haushalts und verlinkt direkt zu den Treffern. Private
Erstattungsdaten und Gesundheitsbelege werden nicht in die allgemeine globale
Suche aufgenommen.

Optional kann ein vertrauenswürdiger lokaler OpenAI-kompatibler
Embedding-Dienst über die Serverkonfiguration
`HOUSEHOLD_DOCUMENT_EMBEDDINGS_URL` und
`HOUSEHOLD_DOCUMENT_EMBEDDINGS_MODEL` eingebunden werden. Ohne Konfiguration
funktioniert weiterhin die Volltextsuche. Editorinnen und Editoren bauen den
Index ausdrücklich in begrenzten Schritten auf; Hybrid-Suche kombiniert
Texttreffer und bekannte Vektortreffer und zeigt die Indexabdeckung an.
Gesundheitsbelege sind nicht Teil dieses Indexes. Ein Modellwechsel erfordert
einen neuen Index; Ablegen oder Hochladen löst allein keine Modellanfrage aus.

Der Versionsvergleich zeigt begrenzte Textunterschiede zwischen ausgewählten
Dokumentseiten. Ein möglicher Vorgänger wird nur bei plausiblen, belegbaren
Übereinstimmungen und früherem Dokumentdatum vorgeschlagen. Die Zuordnung
als abgelöste Fassung erfolgt erst nach Bestätigung; der Vergleich ist keine
rechtliche Bewertung und ersetzt nicht die Sichtung der Originalseiten.

## Wiedervorlage

Aus ausdrücklich beschrifteten Datumsangaben im OCR-Text (etwa „zahlbar bis“
oder „Garantie bis“) werden Erinnerungsvorschläge mit Fundstellenseite
erzeugt. Ein Vorschlag ist keine bestätigte Frist. Erst seine Übernahme oder
die manuelle Erstellung erzeugt eine Wiedervorlage. Erinnerungen können
erledigt oder verworfen werden. Bestätigte offene Termine erscheinen im DMS,
bei Handlungsbedarf kompakt auf der Startseite und in Theas Fristenabfrage.
Es werden dadurch keine externen Push-Nachrichten
oder Zahlungen ausgelöst.

## Mobil und Datenportabilität

In der nativen App ist die Dokumentenablage ein eigener Tab: Suche,
Aktenauswahl mit Pfaden, Upload für Editoren, Verarbeitungsstatus, gelesener
Seitentext und Hinweise auf Duplikate und KI-Titel. Akten-Baum, KI-Ablage und
Rückgängig gibt es in der Web-App. Die Dokumentdaten werden nicht in einem dauerhaften Offline-Cache
gespeichert. Originalvorschau und Download bleiben in der Web-App verfügbar.

Der ZIP-Export im Web enthält begrenzte Dokumentpakete mit den Originaldateien,
Metadaten, Verknüpfungen, Akten und einem prüfbaren Manifest. Vor dem Download
werden Originalgröße und Prüfsumme kontrolliert. Die Datei ist ein portables
Archiv, kein Ersatz für eine vollständige Instanzwiederherstellung.
Gesundheitsbelege und offene Vorschläge sind nicht Bestandteil dieses
allgemeinen Exports.
Instanzweite Backups und deren Restore-Prüfung sind separat unter
[infra/backup](../infra/backup/README.md) beschrieben.

Der Dokumentverlauf protokolliert Benutzeränderungen an Dokumentmetadaten,
Ablage, Verknüpfungen und Erinnerungen. Er zeigt Zeit, Aktion und geänderte
Felder beziehungsweise Beziehungen, nicht den ursprünglichen OCR-Text oder
Dateipfade. Bei einer Gesundheitszuordnung steht dort nur, dass sie sich
geändert hat, nicht für wen. Die Einträge sind für Mitglieder lesbar, nicht über die normale
Anwendungs-API nachträglich bearbeitbar. Der logische Haushaltsimport übernimmt
keine fremden Historieneinträge als authentische Ereignisse.

## Lokale Schemaänderung

Die neuen Tabellen und Richtlinien stehen im gemeinsamen Sollschema
`supabase/migrations/0001_schema.sql`. Bei einer bestehenden Datenbank zunächst
den datenerhaltenden Abgleich planen und prüfen:

```powershell
python scripts/schema_sync.py --target local
```

Erst nach Prüfung und Sicherung den Abgleich mit `--apply` ausführen. Kein
`supabase db reset` für eine Datenbank mit zu erhaltenden Daten. Einzelheiten
stehen in [supabase/README.md](../supabase/README.md).
